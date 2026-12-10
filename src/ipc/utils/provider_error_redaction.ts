/**
 * Longest provider text this module sanitizes. Renderer messages are bounded
 * well below this, so the cut only drops text the caller would truncate
 * anyway, and it keeps the regex passes over untrusted text cheap.
 */
const MAX_PROVIDER_ERROR_INPUT_LENGTH = 4000;

const REDACTED = "[redacted]";

/** Characters that end an unquoted credential value. */
const VALUE_DELIMITER = /[\s"',;&]/;

/** Header lines whose whole value is a credential. */
const CREDENTIAL_HEADER =
  /\b((?:proxy-)?authorization|set-cookie|cookie|(?:x-)?api-?key)(\s*:\s*)[^\r\n]*/gi;

/** A field name that ends in a word marking a secret. */
const SECRET_NAME = String.raw`[\w.-]*?(?:key|token|secret|password|passwd|pwd|credentials?|cookie|authorization|signature|jwt)`;

/**
 * `name=value` or `name: value` where the name is a `SECRET_NAME`; a
 * `name: value` with neither the name nor the value quoted only counts when
 * the value passes `CREDENTIAL_LIKE_VALUE`. A quoted value may lack its
 * closing quote (cut-off provider text), so it then runs to the end of the
 * line.
 */
const SECRET_ASSIGNMENT = new RegExp(
  String.raw`(?<![\w.-])(["']?)(${SECRET_NAME})\1(\s*[:=]\s*)("(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|(?:Bearer|Basic|Token)\s+[^\s"',;&]+|[^\s"',;&]+)`,
  "gi",
);

/**
 * Whether a `name: value` with nothing quoted holds a credential. Credentials
 * carry a digit; prose such as "Invalid token: it has expired" or GoTrue's
 * "Invalid Refresh Token: Refresh Token Not Found" does not, and keeps its
 * explanation. A quoted value is redacted whatever it holds: a passphrase
 * such as `password: 'correct-horse-battery-staple'` has no digit.
 */
const CREDENTIAL_LIKE_VALUE = /\d/;

/**
 * A secret query parameter, OAuth authorization codes included. Its value
 * may legally hold `'`, `,` and `;`, so it ends only where the parameter or
 * the URL does, not at the prose delimiters `SECRET_ASSIGNMENT` stops at.
 */
const URL_QUERY_SECRET = new RegExp(
  String.raw`([?&](?:${SECRET_NAME}|code)=)[^&#\s"<>]+`,
  "gi",
);

/** A bearer credential; real tokens contain a digit or punctuation. */
const BEARER_TOKEN =
  /\bBearer\s+(?=[A-Za-z0-9._~+/-]*[0-9._~+/-])[A-Za-z0-9._~+/-]+=*/gi;

/** JWTs (Supabase API keys, OAuth tokens) and Supabase secret key prefixes. */
const TOKEN_SHAPE =
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*|\b(?:sbp_|sb_secret_)[A-Za-z0-9_-]{8,}/g;

/**
 * Characters that end a URL's authority, where its `user:password@` sits.
 * `"`, `<` and `>` count: a password cannot hold one unencoded, and a JSON
 * body's `"url":"..."` must not run into a later `"email":"...@..."` field.
 */
const URL_AUTHORITY_END_CHARS = String.raw`\s/?#"<>`;

const URL_AUTHORITY_END = new RegExp(`[${URL_AUTHORITY_END_CHARS}]`);

/**
 * `user:password@` in any URL, including Postgres connection strings. The
 * userinfo runs to the last `@` before the authority ends, so a password
 * holding `'`, `,`, `;`, `&`, a raw `@` or text shaped like another secret
 * (`&token=123`) is redacted whole.
 */
const URL_USERINFO = new RegExp(
  String.raw`\b([a-z][a-z0-9+.-]*:\/\/)[^${URL_AUTHORITY_END_CHARS}]+@`,
  "gi",
);

/** Characters of a URL scheme, read back from its `://`. */
const URL_SCHEME_CHAR = /[a-z0-9+.-]/i;

/**
 * Removes credentials from a provider's (Supabase, Neon) error text before it
 * is shown in the renderer, while keeping the explanation, status, URLs and
 * hostnames the user needs to act on the failure.
 *
 * This is a denylist of known credential shapes, so it cannot guarantee that
 * every identifier is gone. Only use it for text shown to the user who owns
 * the connection; send third-party telemetry fixed classification fields
 * instead (see `rules/dyad-errors.md`).
 */
export function redactProviderErrorMessage(text: string): string {
  // URL userinfo goes first: a password may hold text another pattern redacts
  // through to its end (`&token=123@host`), which would take the `@` that
  // `URL_USERINFO` needs and leave the password's prefix behind. Query
  // parameters go next, before `SECRET_ASSIGNMENT` stops a value at a `,`.
  const withoutHeaders = boundProviderErrorText(text)
    .replaceAll(URL_USERINFO, `$1${REDACTED}@`)
    .replaceAll(URL_QUERY_SECRET, `$1${REDACTED}`)
    .replaceAll(CREDENTIAL_HEADER, `$1$2${REDACTED}`);
  return redactSecretAssignments(withoutHeaders)
    .replaceAll(BEARER_TOKEN, `Bearer ${REDACTED}`)
    .replaceAll(TOKEN_SHAPE, REDACTED);
}

/**
 * Redacts every `SECRET_ASSIGNMENT` value, except the prose that
 * `CREDENTIAL_LIKE_VALUE` keeps. A kept match is scanned again from its
 * value, because the value may begin another assignment: in
 * `Invalid token: password='secret123'` the match `token: password=` is
 * prose, and resuming after it, as `replaceAll` does, would skip the quoted
 * password.
 */
function redactSecretAssignments(text: string): string {
  const assignment = new RegExp(SECRET_ASSIGNMENT);
  let redacted = "";
  let copiedUpTo = 0;
  for (
    let match = assignment.exec(text);
    match;
    match = assignment.exec(text)
  ) {
    const [whole, quote = "", name = "", separator = "", value = ""] = match;
    const valueQuote = value[0] === '"' || value[0] === "'" ? value[0] : "";
    if (
      !quote &&
      !valueQuote &&
      !separator.includes("=") &&
      !CREDENTIAL_LIKE_VALUE.test(value)
    ) {
      // The name is never empty, so the scan still moves forward.
      assignment.lastIndex = match.index + whole.length - value.length;
      continue;
    }
    redacted += `${text.slice(copiedUpTo, match.index)}${quote}${name}${quote}${separator}${valueQuote}${REDACTED}${valueQuote}`;
    copiedUpTo = match.index + whole.length;
  }
  return redacted + text.slice(copiedUpTo);
}

/**
 * Cuts untrusted text to the sanitizer's input bound. A cut inside a
 * credential leaves a prefix no pattern recognizes (a URL's `user:pass`
 * before its `@`, a token before the digit or signature that marks it), so
 * the partial value at the cut is dropped rather than shown.
 */
function boundProviderErrorText(text: string): string {
  if (text.length <= MAX_PROVIDER_ERROR_INPUT_LENGTH) return text;
  let end = MAX_PROVIDER_ERROR_INPUT_LENGTH;
  if (!VALUE_DELIMITER.test(text[end])) {
    while (end > 0 && !VALUE_DELIMITER.test(text[end - 1])) end--;
  }
  return text.slice(0, startOfUrlOpenAt(text, end));
}

/**
 * Moves a cut at `end` back to the start of a URL whose authority runs past
 * it. The authority holds `user:password@`, and a password may contain any
 * value delimiter, so the walk back to a delimiter can stop inside one and
 * leave the `@` that `URL_USERINFO` needs past the cut.
 */
function startOfUrlOpenAt(text: string, end: number): number {
  const separator = text.lastIndexOf("://", end - 3);
  if (separator < 0) return end;
  for (let i = separator + 3; i <= end && i < text.length; i++) {
    if (URL_AUTHORITY_END.test(text[i])) return end;
  }
  let start = separator;
  while (start > 0 && URL_SCHEME_CHAR.test(text[start - 1])) start--;
  return start;
}
