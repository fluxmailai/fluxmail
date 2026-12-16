import { Parser } from 'htmlparser2';
import type { EmailAddress, Message, Thread } from './types.js';

// Mail can carry text a person never sees: HTML that is commented out or styled away, and characters with
// no glyph. An agent reads all of it, which makes it the place to hide instructions for the agent. These
// helpers remove what they can be sure is hidden. They leave text hidden by a style sheet class or by a
// colour that matches the background, because guessing there would remove text a person does see.

/**
 * Characters that draw nothing: the soft hyphen, combining grapheme joiner, zero-width space, word joiner,
 * invisible operators, byte order mark, Mongolian vowel separator, variation selectors and the Unicode tag
 * block. Tags and variation selectors can spell text invisibly. One emoji or text presentation selector
 * after a character stays, because emoji need it. So do the zero-width joiner and non-joiner and the
 * direction marks and controls, which emoji and several scripts need. Removing the tag block turns a
 * subdivision flag emoji into a plain black flag.
 */
// oxlint-disable-next-line no-misleading-character-class -- It matches combining marks, such as the combining grapheme joiner and variation selectors, one at a time on purpose.
const INVISIBLE_CHARACTERS = /[­͏᠎​⁠-⁤﻿︀-︍\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]|(?<=[︀-️\u{E0100}-\u{E01EF}])[︎️]/gu;
const NUMERIC_REFERENCE = /&#(?:x([\da-f]+)|(\d+));?/gi;
const INVISIBLE_NAMED_REFERENCE =
  /&(?:shy|ZeroWidthSpace|NegativeVeryThinSpace|NegativeThinSpace|NegativeMediumSpace|NegativeThickSpace|NoBreak|ApplyFunction|af|InvisibleTimes|it|InvisibleComma|ic);/g;

function isInvisible(codePoint: number): boolean {
  return (
    codePoint === 0xad ||
    codePoint === 0x34f ||
    codePoint === 0x180e ||
    codePoint === 0x200b ||
    (codePoint >= 0x2060 && codePoint <= 0x2064) ||
    codePoint === 0xfeff ||
    (codePoint >= 0xfe00 && codePoint <= 0xfe0d) ||
    (codePoint >= 0xe0000 && codePoint <= 0xe007f) ||
    (codePoint >= 0xe0100 && codePoint <= 0xe01ef)
  );
}

/** Remove characters that draw nothing from text an agent reads. */
export function removeInvisibleCharacters(value: string): string {
  return value.replace(INVISIBLE_CHARACTERS, '');
}

function replaceInvisibleReferences(html: string, replacement: (reference: string) => string): string {
  return html
    .replace(NUMERIC_REFERENCE, (match, hex: string | undefined, decimal: string | undefined) =>
      isInvisible(hex !== undefined ? Number.parseInt(hex, 16) : Number(decimal)) ? replacement(match) : match,
    )
    .replace(INVISIBLE_NAMED_REFERENCE, replacement);
}

// Real mail needs one pass. Each further one is a reference hidden inside another.
const MAX_REFERENCE_PASSES = 8;

/** The same characters written as HTML character references. */
function removeInvisibleReferences(html: string): string {
  // Removing a reference can join the text around it into another one, so repeat until nothing changes.
  let current = html;
  for (let pass = 0; pass < MAX_REFERENCE_PASSES; pass += 1) {
    const next = replaceInvisibleReferences(current, () => '');
    if (next === current) return next;
    current = next;
  }
  // Nested deeper than that, the rest are left as text a person would see, which joins nothing.
  return replaceInvisibleReferences(current, (reference) => `&amp;${reference.slice(1)}`);
}

// Mail clients don't render these, so their content goes with the tags. The head isn't here: a head that
// is never closed would take the body with it, and these are the parts of a head that hold text.
const UNRENDERED_TAGS = new Set(['script', 'style', 'template', 'title', 'noframes', 'noembed', 'datalist', 'rp']);
// Height, width and overflow only apply to a box. These elements are one unless a style says otherwise, and
// so is any element with one of these display values. A table and its cells grow to fit what they hold.
const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'center',
  'dd',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'ul',
]);
const BOX_DISPLAYS = new Set([
  'block',
  'inline-block',
  'flex',
  'inline-flex',
  'grid',
  'inline-grid',
  'flow-root',
  'list-item',
]);
// Nesting deeper than any real message. The rest of such a body is left as it is, which keeps a crafted
// one from slowing every read and loses no text.
const MAX_DEPTH = 512;

interface StyleSheetEffects {
  /** A rule sets a font size, which an element with no size of its own may take. */
  sizesText: boolean;
  /** A rule sets a font size with !important, which beats an element's inline size. */
  overridesInlineSize: boolean;
  /** A rule shows an element that an inline style hides, as a layout does for its phone-only blocks. */
  revealsElements: boolean;
}

/** Whether a style sheet has a font or font-size declaration marked !important. */
function hasImportantFontSize(sheet: string): boolean {
  const property = /\bfont(?:-size)?\s*:/gi;
  const declarationEnd = /[;{}]/g;
  // Each search starts where the last declaration ended, so a crafted sheet is read once.
  for (let match = property.exec(sheet); match; match = property.exec(sheet)) {
    declarationEnd.lastIndex = property.lastIndex;
    const end = declarationEnd.exec(sheet)?.index ?? sheet.length;
    if (/!\s*important$/i.test(sheet.slice(property.lastIndex, end).trimEnd())) return true;
    property.lastIndex = end;
  }
  return false;
}

/** What the message's style sheets may do to any element. */
function styleSheetEffects(html: string): StyleSheetEffects {
  const effects: StyleSheetEffects = { sizesText: false, overridesInlineSize: false, revealsElements: false };
  const open = /<style\b/gi;
  const close = /<\/style/gi;
  for (let match = open.exec(html); match; match = open.exec(html)) {
    close.lastIndex = match.index;
    const end = close.exec(html)?.index ?? html.length;
    const sheet = html.slice(match.index, end);
    effects.sizesText ||= /\bfont(?:-size)?\s*:/i.test(sheet);
    effects.overridesInlineSize ||= hasImportantFontSize(sheet);
    effects.revealsElements ||= /\bdisplay\s*:\s*(?!none\b)[a-z-]+\s*!\s*important/i.test(sheet);
    open.lastIndex = end;
  }
  return effects;
}

const ROOT_FONT_PX = 16;
/** Text this small can't be read, and mail hides text with a size of 0 or 1px. */
const HIDDEN_FONT_PX = 1;

const ABSOLUTE_FONT_UNITS: Readonly<Record<string, number>> = {
  px: 1,
  pt: 4 / 3,
  pc: 16,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 101.6,
};
/** Values that leave the size where the parent set it. */
const INHERITED_SIZE = new Set(['inherit', 'unset', 'revert', 'revert-layer']);
const FONT_KEYWORDS = new Set([
  'xx-small',
  'x-small',
  'small',
  'medium',
  'large',
  'x-large',
  'xx-large',
  'xxx-large',
  'math',
  'initial',
]);

function cssUnescape(value: string): string {
  return value.replace(
    /\\(?:([\da-f]{1,6})[ \t\n\f\r]?|([^\n\f\r]))/gi,
    (match, hex: string | undefined, char: string) => {
      if (hex === undefined) return char;
      const codePoint = Number.parseInt(hex, 16);
      return codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
    },
  );
}

/** Split a style attribute on the semicolons that end a declaration, not ones in a string or url(). */
function splitDeclarations(style: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | undefined;
  let depth = 0;
  for (let index = 0; index < style.length; index += 1) {
    const char = style[index]!;
    if (char === '\\') index += 1;
    else if (quote) {
      if (char === quote) quote = undefined;
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')') depth = Math.max(0, depth - 1);
    else if (char === ';' && depth === 0) {
      parts.push(style.slice(start, index));
      start = index + 1;
    }
  }
  parts.push(style.slice(start));
  return parts;
}

/**
 * The declarations of a style attribute by property, with the cascade's rule that !important wins. A
 * `font` shorthand also sets `font-size`, so the two follow that rule and the order they are written in.
 */
function styleDeclarations(style: string): Map<string, string> {
  const declared = new Map<string, { value: string; important: boolean }>();
  const declare = (property: string, value: string, important: boolean) => {
    if (important || !declared.get(property)?.important) declared.set(property, { value, important });
  };
  for (const part of splitDeclarations(style.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' '))) {
    const colon = part.indexOf(':');
    if (colon < 0) continue;
    const property = cssUnescape(part.slice(0, colon).trim()).toLowerCase();
    // An escape is read after the value is trimmed: "none\\9" is not "none", and a browser ignores it.
    const written = part.slice(colon + 1).trim();
    const important = /!\s*important$/i.test(written);
    const value = cssUnescape(important ? written.replace(/!\s*important$/i, '').trimEnd() : written).toLowerCase();
    if (!property || !value) continue;
    declare(property, value, important);
    if (property === 'font') declare('font-size', fontShorthandSize(value), important);
  }
  return new Map([...declared].map(([property, { value }]) => [property, value]));
}

const ZERO_LENGTH = /^[+-]?(?:0+(?:\.0*)?|\.0+)(?:[a-z]+|%)?$/;
const NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)%?$/;
const SIZE = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+))([a-z]*|%)$/;

/** Whether a height or width is zero. A percentage of a box with no set size isn't, whatever the number. */
function isZero(value: string | undefined): boolean {
  return value !== undefined && !value.endsWith('%') && ZERO_LENGTH.test(value);
}

/** Whether a style sets any of the properties to something other than zero or none. */
function declares(style: Map<string, string>, properties: readonly string[]): boolean {
  return properties.some((property) => {
    const value = style.get(property);
    return value !== undefined && !value.split(/\s+/).every((part) => ZERO_LENGTH.test(part) || part === 'none');
  });
}

function clips(value: string | undefined): boolean {
  return value === 'hidden' || value === 'clip';
}

/** Whether an element and everything in it is hidden in a way its descendants can't undo. */
function hidesSubtree(name: string, attributes: Record<string, string>, style: Map<string, string>): boolean {
  const display = style.get('display');
  if (display !== undefined ? display === 'none' : 'hidden' in attributes) return true;

  // An animation or transition can fade the element in, so its opacity only counts without one.
  const opacity = style.get('opacity');
  if (
    opacity !== undefined &&
    NUMBER.test(opacity) &&
    Number.parseFloat(opacity) <= 0 &&
    !declares(style, ['animation', 'animation-name', 'transition', 'transition-property'])
  ) {
    return true;
  }

  if (display !== undefined ? !BOX_DISPLAYS.has(display.split(/\s+/)[0]!) : !BLOCK_TAGS.has(name)) return false;
  const overflow = style.get('overflow')?.split(/\s+/) ?? [];
  const clipsX = clips(style.get('overflow-x') ?? overflow[0]);
  const clipsY = clips(style.get('overflow-y') ?? overflow[1] ?? overflow[0]);
  // Padding gives a box with no height or width a size, as in a block that keeps a picture's proportions.
  const zeroHeight =
    (isZero(style.get('height')) || isZero(style.get('max-height'))) &&
    !declares(style, ['min-height', 'padding', 'padding-top', 'padding-bottom', 'padding-block']);
  const zeroWidth =
    (isZero(style.get('width')) || isZero(style.get('max-width'))) &&
    !declares(style, ['min-width', 'padding', 'padding-left', 'padding-right', 'padding-inline']);
  return (zeroHeight && clipsY) || (zeroWidth && clipsX);
}

/**
 * The font size a declaration gives, in pixels. A size is inherited, and layouts set 0 on a wrapper and
 * a real size on its columns, so the columns' text must stay. A value that can't be worked out counts
 * as readable. So does a size that a font element's size attribute or the message's style sheet may set.
 */
function fontSizePx(value: string, parentPx: number): number {
  if (INHERITED_SIZE.has(value)) return parentPx;
  if (value === 'smaller') return parentPx / 1.2;
  if (value === 'larger') return parentPx * 1.2;
  if (FONT_KEYWORDS.has(value) || value.includes('(')) return ROOT_FONT_PX;
  const match = SIZE.exec(value);
  // An invalid declaration is ignored, so the inherited size applies.
  if (!match) return parentPx;
  const amount = Number(match[1]);
  const unit = match[2]!;
  if (amount < 0 || (unit === '' && amount !== 0)) return parentPx;
  if (amount === 0) return 0;
  if (unit === 'em') return amount * parentPx;
  if (unit === '%') return (amount * parentPx) / 100;
  if (unit === 'rem') return amount * ROOT_FONT_PX;
  if (unit === 'ex' || unit === 'ch') return (amount * parentPx) / 2;
  const factor = ABSOLUTE_FONT_UNITS[unit];
  return factor !== undefined ? amount * factor : ROOT_FONT_PX;
}

/** The size a `font` shorthand sets, as a font-size value. One that can't be picked out counts as readable. */
function fontShorthandSize(font: string): string {
  if (INHERITED_SIZE.has(font)) return font;
  for (const token of font.split(/\s+/)) {
    const size = token.split('/')[0]!;
    // The size is the part before a line height, a number with a unit, or a size keyword.
    if (token.includes('/') || (SIZE.test(size) && /[a-z%]$/.test(size)) || FONT_KEYWORDS.has(size)) return size;
    if (size === 'smaller' || size === 'larger') return size;
  }
  return 'medium';
}

interface InheritedStyle {
  fontPx: number;
  invisible: boolean;
}

const ROOT_STYLE: InheritedStyle = { fontPx: ROOT_FONT_PX, invisible: false };

/**
 * Remove the parts of an HTML body that a mail client doesn't show: comments, scripts, style sheets, and
 * elements hidden by the `hidden` attribute or an inline style. Hidden parts are cut out of the source,
 * so the rest of the markup is unchanged. Invisible characters go too.
 */
export function removeHiddenHtml(html: string): string {
  const cuts: Array<[start: number, end: number]> = [];
  const inherited: InheritedStyle[] = [];
  // While inside a hidden element, only its depth is tracked.
  let hiddenFrom = 0;
  let hiddenDepth = 0;
  // Where a table starts that ended a hidden paragraph. See onclosetag.
  let hiddenTableAt = -1;
  // A message with no doctype, or an old one, is laid out by the rules browsers kept from the 1990s.
  let quirks = true;
  let stopped = false;
  const styleSheet = styleSheetEffects(html);

  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (stopped) return;
        if (inherited.length + hiddenDepth >= MAX_DEPTH) {
          // A hidden element that is still open has no end to find, so it takes the rest with it.
          if (hiddenDepth > 0) cuts.push([hiddenFrom, html.length]);
          stopped = true;
          parser.pause();
          return;
        }
        if (hiddenDepth > 0) {
          hiddenDepth += 1;
          return;
        }
        const style = attributes.style ? styleDeclarations(attributes.style) : new Map<string, string>();
        // A style sheet may show an element it can name, so an inline style alone doesn't hide that one.
        const named = 'class' in attributes || 'id' in attributes;
        const revealable = styleSheet.revealsElements && named;
        if (
          UNRENDERED_TAGS.has(name) ||
          (!revealable && hidesSubtree(name, attributes, style)) ||
          (name === 'table' && parser.startIndex === hiddenTableAt)
        ) {
          hiddenFrom = parser.startIndex;
          hiddenDepth = 1;
          return;
        }
        const parent = inherited.at(-1) ?? ROOT_STYLE;
        const fontSize = style.get('font-size');
        const visibility = style.get('visibility');
        // Without a size of its own, an element under a wrapper with no size may still get one: from a
        // font element's size attribute, from a style sheet rule, or because it is a table in a message
        // with no doctype, which doesn't take its wrapper's size. Its text stays.
        const resized =
          parent.fontPx <= HIDDEN_FONT_PX &&
          (styleSheet.sizesText || (name === 'font' && 'size' in attributes) || (name === 'table' && quirks));
        let fontPx = parent.fontPx;
        if (fontSize !== undefined) fontPx = fontSizePx(fontSize, parent.fontPx);
        else if (resized) fontPx = ROOT_FONT_PX;
        // A style sheet's !important size beats an inline one, so a named element may be readable.
        if (fontPx <= HIDDEN_FONT_PX && named && styleSheet.overridesInlineSize) fontPx = ROOT_FONT_PX;
        let invisible = parent.invisible;
        if (visibility === 'hidden' || visibility === 'collapse') invisible = true;
        else if (visibility === 'visible') invisible = false;
        inherited.push({ fontPx, invisible });
      },
      onclosetag(name, isImplied) {
        if (stopped) return;
        if (hiddenDepth === 0) {
          inherited.pop();
          return;
        }
        hiddenDepth -= 1;
        if (hiddenDepth > 0) return;
        // An element closed by another tag or by the end of the input ends where that begins. A void
        // element reports its own tag again.
        const closedByNextTag = isImplied && parser.startIndex !== hiddenFrom;
        cuts.push([hiddenFrom, closedByNextTag ? parser.startIndex : parser.endIndex + 1]);
        // This parser ends a paragraph where a table starts. A browser reading a message with no doctype
        // keeps the table inside the paragraph, so the table of a hidden paragraph is hidden too.
        if (
          quirks &&
          closedByNextTag &&
          name === 'p' &&
          /^<table[\s/>]/i.test(html.slice(parser.startIndex, parser.startIndex + 7))
        ) {
          hiddenTableAt = parser.startIndex;
        }
      },
      ontext() {
        if (stopped || hiddenDepth > 0) return;
        const { fontPx, invisible } = inherited.at(-1) ?? ROOT_STYLE;
        if (invisible || fontPx <= HIDDEN_FONT_PX) cuts.push([parser.startIndex, parser.endIndex + 1]);
      },
      oncomment() {
        if (!stopped && hiddenDepth === 0) cuts.push([parser.startIndex, parser.endIndex + 1]);
      },
      // A browser treats <!anything> and <?anything?> as comments. Only the doctype stays.
      onprocessinginstruction(name, data) {
        if (stopped) return;
        if (name.toLowerCase() === '!doctype') {
          // The plain doctype, an XHTML one, or one that names its DTD file.
          if (/^!doctype\s+html\s*$/i.test(data) || /xhtml|\.dtd/i.test(data)) quirks = false;
        } else if (hiddenDepth === 0) {
          cuts.push([parser.startIndex, parser.endIndex + 1]);
        }
      },
    },
    { decodeEntities: true },
  );
  parser.write(html);
  parser.end();

  let visible = '';
  let position = 0;
  for (const [start, end] of cuts) {
    visible += html.slice(position, start);
    position = Math.max(position, end);
  }
  visible += html.slice(position);
  return removeInvisibleReferences(removeInvisibleCharacters(visible));
}

function visibleAddress(address: EmailAddress): EmailAddress {
  return address.name === undefined ? address : { ...address, name: removeInvisibleCharacters(address.name) };
}

/**
 * A message's subject, preview, search excerpt and display names without invisible characters. IDs,
 * addresses, folders, labels and attachment names are left alone, because an agent passes them back.
 */
export function withoutHiddenMetadata<T extends Message>(message: T): T {
  // Cleaning must never be what fails a read, so a field a provider left out is skipped.
  return {
    ...message,
    ...(typeof message.subject === 'string' ? { subject: removeInvisibleCharacters(message.subject) } : {}),
    ...(message.snippet !== undefined ? { snippet: removeInvisibleCharacters(message.snippet) } : {}),
    ...(message.searchContext?.status === 'matched'
      ? {
          searchContext: {
            ...message.searchContext,
            excerpt: removeInvisibleCharacters(message.searchContext.excerpt),
          },
        }
      : {}),
    ...(message.from ? { from: visibleAddress(message.from) } : {}),
    ...(Array.isArray(message.to) ? { to: message.to.map(visibleAddress) } : {}),
    ...(message.cc ? { cc: message.cc.map(visibleAddress) } : {}),
    ...(message.bcc ? { bcc: message.bcc.map(visibleAddress) } : {}),
    ...(message.replyTo ? { replyTo: message.replyTo.map(visibleAddress) } : {}),
  };
}

/** One body part as an agent should read it. */
export function visibleBodyPart(message: Message, format: 'text' | 'html'): string | undefined {
  const value = message.body?.[format];
  if (value === undefined) return value;
  return format === 'html' ? removeHiddenHtml(value) : removeInvisibleCharacters(value);
}

/** A message as an agent should read it: no hidden HTML and no invisible characters. */
export function withoutHiddenContent<T extends Message>(message: T): T {
  const text = visibleBodyPart(message, 'text');
  const html = visibleBodyPart(message, 'html');
  return {
    ...withoutHiddenMetadata(message),
    ...(message.body
      ? { body: { ...message.body, ...(text !== undefined ? { text } : {}), ...(html !== undefined ? { html } : {}) } }
      : {}),
  };
}

/** A thread as an agent should read it. */
export function threadWithoutHiddenContent(thread: Thread): Thread {
  return {
    ...thread,
    subject: removeInvisibleCharacters(thread.subject),
    messages: thread.messages.map((message) => withoutHiddenContent(message)),
  };
}
