/**
 * Whether this document is rendered inside another document.
 *
 * Read from the window at call time rather than captured at module load, so
 * the answer cannot be frozen at import. Browser code only: a server render
 * has no frame to ask about.
 *
 * This says nothing about who framed the page or what it permits. Trust in a
 * dashboard comes from the pinned capability handshake in
 * `shared/embed-protocol/`; framing only decides presentation and defaults.
 */
export function isFramed(current: Window): boolean {
  return current.parent !== current;
}
