import type { TelemetryProperties } from '../telemetry.js';

/**
 * Route handlers describe their own operation through a request variable so the
 * REST telemetry middleware can attach the properties to one event.
 */
interface OperationTelemetryContext {
  get(key: 'restTelemetry'): TelemetryProperties | undefined;
  set(key: 'restTelemetry', value: TelemetryProperties): void;
}

interface OperationErrorContext {
  get(key: 'restOperationError'): unknown;
  set(key: 'restOperationError', value: unknown): void;
}

/** Add safe, aggregate properties to the telemetry event for the current request. */
export function setOperationProperties(c: OperationTelemetryContext, properties: TelemetryProperties): void {
  c.set('restTelemetry', { ...c.get('restTelemetry'), ...properties });
}

export function operationProperties(c: OperationTelemetryContext): TelemetryProperties | undefined {
  return c.get('restTelemetry');
}

/**
 * Keep the error a route handler turned into a response, so the telemetry middleware
 * can report its allowlisted provider failure detail.
 */
export function setOperationError(c: OperationErrorContext, error: unknown): void {
  c.set('restOperationError', error);
}

export function operationError(c: OperationErrorContext): unknown {
  return c.get('restOperationError');
}
