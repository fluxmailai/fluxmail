import { ImapFlow, type ImapFlowOptions } from 'imapflow';
import nodemailer, { type Transporter } from 'nodemailer';
import { EmailError, type EmailAddress, type FailurePhase } from '@fluxmail/core';
import { isDroppedConnection, mapImapError, watchConnectionErrors } from './errors.js';
import type { ImapCredentials, ImapStateStore } from './types.js';
import { IMAP_PARSER_LIMITS } from './limits.js';

export interface ImapProviderOptions {
  accountId: string;
  email: string;
  displayName?: string;
  credentials: ImapCredentials;
  store: ImapStateStore;
  imapFactory?: (options: ImapFlowOptions) => ImapFlow;
  /**
   * How long the connection of a finished list or search stays signed in for the next one, which then skips
   * connecting, signing in and listing the folders. Unset, each list or search with a signal opens its own
   * connection and closes it. Leave it unset when imapFactory lends connections that it reuses itself.
   */
  searchConnectionIdleMs?: number;
  smtpFactory?: (credentials: ImapCredentials['smtp']) => Transporter;
  resolveSender?: (email: string) => EmailAddress | undefined;
}

/**
 * Run one IMAP step, recording it as the failure phase if it throws. `secure` says whether the connection
 * uses implicit TLS.
 */
export async function imapStep<T>(phase: FailurePhase, fn: () => Promise<T>, secure = false): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw mapImapError(error, phase, secure);
  }
}

/**
 * How long a kept search connection gets to answer before the search that would reuse it connects again
 * instead. A connection whose network went away, such as after a change of Wi-Fi, still looks open and
 * would answer nothing until the search's own deadline.
 */
const KEPT_CONNECTION_CHECK_MS = 2_000;

/** Kept connections that have just answered a check, which also told them of mail that arrived or left. */
export const justChecked = new WeakSet<ImapFlow>();

/** Whether the connection answers a NOOP in time. imapflow resolves a NOOP on a connection that dropped. */
async function answers(client: ImapFlow, signal: AbortSignal): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const answered = await untilAborted(
      Promise.race([
        client.noop().then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), KEPT_CONNECTION_CHECK_MS);
        }),
      ]),
      signal,
    );
    return answered && client.usable;
  } catch {
    signal.throwIfAborted();
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Settle with the promise, or reject with the signal's reason once it aborts.
 * Closing a connecting ImapFlow client doesn't settle its connect().
 */
export function untilAborted<T>(value: Promise<T>, signal: AbortSignal): Promise<T> {
  const promise = Promise.resolve(value);
  promise.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- Callers expect the signal's own abort reason.
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    // oxlint-disable-next-line promise/catch-or-return -- catch() passes every rejection to reject, so this chain can't reject.
    promise
      .then(resolve)
      .catch(reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
}

/**
 * How long to wait before connecting again after the server closed a new
 * connection. A server at its connection limit often accepts one once another
 * command finishes.
 */
const RECONNECT_DELAY_MS = 1_000;

export const reconnectDelay = () => new Promise((resolve) => setTimeout(resolve, RECONNECT_DELAY_MS));

/** close() ended this connection while it was opening. */
class ClosedDuringSetupError extends EmailError {}

export function smtpTransportOptions(config: ImapCredentials['smtp']) {
  return {
    host: config.host,
    port: config.port,
    secure: config.security === 'tls',
    requireTLS: config.security === 'starttls',
    auth: { user: config.user, pass: config.password },
    // Nodemailer waits 30 seconds for a greeting by default, as long as the
    // whole setup check. Fail sooner so a security mode mismatch, or a server
    // that accepted TLS but stays silent, is reported before then.
    greetingTimeout: 10_000,
  };
}

/**
 * The connections of one IMAP mailbox: the shared IMAP connection, the connection a finished list or search
 * leaves for the next one, and the SMTP transport.
 */
export abstract class ImapConnection {
  protected imap?: ImapFlow;
  protected connectingImap?: ImapFlow;
  protected imapConnection?: Promise<ImapFlow>;
  /** The connection of the last list or search, kept signed in for the next one. */
  private idleSearch?: { client: ImapFlow; timer: NodeJS.Timeout };
  protected smtp?: Transporter;

  /** Counts close() calls, so a reconnect that waited doesn't reopen a closed provider. */
  protected closes = 0;
  /** How many changes that hold no folder lock are running on the shared connection. */
  protected unlockedChanges = 0;

  constructor(protected readonly options: ImapProviderOptions) {}

  private imapOptions(): ImapFlowOptions {
    const config = this.options.credentials.imap;
    return {
      host: config.host,
      port: config.port,
      secure: config.security === 'tls',
      ...(config.security === 'starttls' ? { doSTARTTLS: true } : {}),
      auth: { user: config.user, pass: config.password },
      logger: false,
      clientInfo: { name: 'Fluxmail' },
      ...IMAP_PARSER_LIMITS,
    };
  }

  /**
   * Runs a change on the shared connection that holds no folder lock, such as an APPEND. It isn't tried again when
   * the connection closes, so a thread search keeps the connection open for it.
   */
  protected async unlockedChange<T>(fn: () => Promise<T>): Promise<T> {
    this.unlockedChanges += 1;
    try {
      return await fn();
    } finally {
      this.unlockedChanges -= 1;
    }
  }

  protected buildSmtp(): Transporter {
    if (this.options.smtpFactory) return this.options.smtpFactory(this.options.credentials.smtp);
    return nodemailer.createTransport(smtpTransportOptions(this.options.credentials.smtp));
  }

  protected async client(): Promise<ImapFlow> {
    if (this.imap?.usable) return this.imap;
    this.imapConnection ??= (async () => {
      const closes = this.closes;
      try {
        for (let attempt = 0; ; attempt++) {
          try {
            return await this.connect();
          } catch (error) {
            // The kept search connection may hold the place on the server that this one needs, which a
            // server can refuse in more ways than dropping the connection.
            const freed = this.closeIdleSearch();
            if (attempt > 0 || error instanceof ClosedDuringSetupError || !(freed || isDroppedConnection(error)))
              throw error;
            await reconnectDelay();
            if (this.closes !== closes) throw error;
          }
        }
      } finally {
        this.imapConnection = undefined;
      }
    })();
    return this.imapConnection;
  }

  /** The kept search connection, if it still answers. The caller then owns it. */
  protected async takeIdleSearch(signal: AbortSignal): Promise<ImapFlow | undefined> {
    const idle = this.idleSearch;
    if (!idle) return undefined;
    this.idleSearch = undefined;
    clearTimeout(idle.timer);
    const client = idle.client;
    let alive = false;
    try {
      alive = client.usable && (await answers(client, signal));
    } finally {
      // Also when the caller gave up during the check.
      if (!alive) client.close();
    }
    if (!alive) return undefined;
    justChecked.add(client);
    return client;
  }

  /**
   * Keep a finished search's connection for the next list or search. One is kept, so searches that ran at the
   * same time don't hold more of the server's connection limit than the one that finished first.
   */
  protected keepIdleSearch(client: ImapFlow, idleMs: number): void {
    if (this.idleSearch) {
      client.close();
      return;
    }
    const timer = setTimeout(() => {
      if (this.idleSearch?.client === client) this.closeIdleSearch();
    }, idleMs);
    timer.unref();
    this.idleSearch = { client, timer };
  }

  /** Closes the kept search connection. Returns whether there was one. */
  protected closeIdleSearch(): boolean {
    const idle = this.idleSearch;
    if (!idle) return false;
    this.idleSearch = undefined;
    clearTimeout(idle.timer);
    idle.client.close();
    return true;
  }

  protected newClient(): ImapFlow {
    const client = this.options.imapFactory?.(this.imapOptions()) ?? new ImapFlow(this.imapOptions());
    watchConnectionErrors(client);
    return client;
  }

  private async connect(): Promise<ImapFlow> {
    const client = this.newClient();
    this.connectingImap = client;
    try {
      await client.connect();
      if (this.connectingImap !== client) {
        client.close();
        throw new ClosedDuringSetupError(
          'provider_unavailable',
          'The IMAP connection was closed during setup.',
          undefined,
          { reason: 'connection_reset' },
        );
      }
      this.imap = client;
      return client;
    } catch (error) {
      client.close();
      throw mapImapError(error, 'connect', this.options.credentials.imap.security === 'tls');
    } finally {
      if (this.connectingImap === client) this.connectingImap = undefined;
    }
  }
}
