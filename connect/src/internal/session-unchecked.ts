/** p213 CON-01 — what the server says and the browser reads when nobody could check a session. */

/** Set on every such answer. */
export const SESSION_UNCHECKED_HEADER = 'x-session-unchecked'
/** `error` in the body of such an answer. */
export const SESSION_UNCHECKED_ERROR = 'session_unchecked'
/** The pause before the browser asks again: the smallest one `Retry-After` can carry. */
export const SESSION_UNCHECKED_RETRY_AFTER_SECONDS = 1
