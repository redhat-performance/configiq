# ADR: The dashboard owns the navigation, the site owns the page

**Date**: 2026-12-15
**Status**: Accepted

## Context

The first plugin release framed the whole ConfigIQ site behind one console
entry, `/configiq/*`. The site rendered its own masthead and sidebar inside the
iframe, so the console showed two navigations: its own and a second, slightly
different one about 300 pixels inside it. The plugin also drew a header of its
own ("ConfigIQ", *Open in new tab*, *Reload embedded page*, and a paragraph
explaining the OpenShift authorization prompt). Nothing in that header was a
console control, and the paragraph existed only to explain the consequences of
one of its buttons.

The console does not have to accept a framed application as a single opaque
page. Its navigation model supports a section nested inside another section
(`NavSection` renders its children recursively, and `NavItemProperties.section`
says which section an item belongs to), which is how *Cluster settings →
General settings / Storage classes* is built. It also keys every routed element
by the extension's own identifier, so moving between two routes that share a
module remounts the page rather than reusing one instance.

Two things followed from dropping the site's sidebar. The site's own cross-tool
links (the home page cards, the "related tool" links) would move the iframe
while the console's highlight stayed on the old entry, so the console would be
lying about where the user is. And a console route the plugin cannot reach — a
documentation subpage, say — must not become unreachable because the site's
chrome is gone.

## Decision

**One console entry per tool, and the console's navigation is the only tool
navigation.** `plugin/src/tools.ts` is the single list: a label and the site
path. `extensions.ts` derives a section child and a route from each entry, so
its console path, its link and the path the site is allowed to request cannot
drift apart. `app.navigation/section` makes *ConfigIQ* a section under
*Community plugins*, so it expands in place instead of adding a second
top-level group, and every entry is a route with the same path as its link so
the highlight matches exactly one page.

**The plugin renders the frame and nothing else.** No title, no buttons, no
explanatory paragraph, no padding. The console supplies the page title and the
navigation; a second header saying "ConfigIQ" above a page that already says
ConfigIQ is noise, and *Open in new tab* was the only reason the authorization
paragraph existed.

**The site hides its own chrome before the first paint, and gets it back if the
console has nothing to offer, as presentation only.** The root layout sets
`data-framed` on `<html>` when `window.top !== window.self`; `app/globals.css`
removes the masthead, sidebar and the main container's insets while that
attribute is present and `data-standalone-chrome` is not. Hiding early is what
makes the frame look like a page of the console rather than a second site: the
first version of this waited for the handshake to hide, and every page load and
every console navigation flashed the site's own masthead and sidebar for as
long as the reply took. Waiting was the careful choice, but a whole second of
someone else's chrome is worse than a moment of none.

The reveal is what keeps that honest. `FramedNavigation` sets
`data-standalone-chrome` once the dashboard has answered and offered no path —
after a short grace, so the offer that follows a reply as a separate message
does not flicker — and clears it again if an offer arrives later. A console that
lists no entries — an older bundle, or one that registered a single opaque page
— cannot route to another tool, so the site's sidebar is the only way to reach
one and must come back. Neither attribute grants anything: deployment controls
remain gated by the pinned capability handshake.

**A link the console has an entry for is the console's navigation.** The
console offers the site paths it routed in a `navigation:offer` message, sent
after the capability reply. In framed mode the site intercepts a same-origin
anchor click only when its resolved path is in that list — no query, no
fragment, no modifier keys — and posts `navigate:request`; the plugin validates
its pinned origin, its own frame and the offered path, then moves the console
route. A link to the entry the frame is already under is left to the frame: on a
documentation subpage, going back to `/docs` must not be swallowed by a console
navigation that would change nothing. Everything else keeps navigating inside
the frame: a documentation subpage, an in-page anchor, a link that carries state
in a query.

The console's highlight is exact for the entries and stale for everything under
them: a page with no entry of its own — the site's home cards for a tool the
console does not list, a documentation subpage — moves the frame while the
console keeps the entry it mounted. That is deliberate. The alternative is a
console route for every page of a site it does not own, which would put the
site's internal structure in the console's navigation, and the frame is the one
part of the screen that is clearly the site. What the rule prevents is the worse
stale case: the console claiming one page while the frame shows a different
entry's page.

The message carries a path, not a URL: the console owns its routes, so the site
picks from a list rather than supplying an address to render. Three checks
stack, and they are not the same check:

1. `sitePathSchema` requires an absolute path and refuses a scheme, host,
   query, fragment, backslash and a literal `..` segment. It does not decode:
   `/unused/%2e%2e/predict` satisfies it.
2. The path must be one the console offered. That is what refuses the encoded
   segment above, and any other path the console has no entry for.
3. The frame validates the `href` attribute as written, before any URL
   parsing. Normalization would turn `/unused/../predict` into an offered
   path, so the rule has to see the link the page actually contains.

Together they mean a page cannot be talked into leaving the site, and the
console is never asked for a route it did not advertise.

**Speaking the newer protocol is optional in both directions, and never at the
cost of the older one.** Navigation is a message of its own rather than a field
on the capability reply. The reply is validated strictly by every deployed site,
so a new field there would fail the whole handshake — hiding deployment
controls — until the site was upgraded too. A new console therefore still sends
last year's reply and adds an offer after it: an older page ignores the offer and
keeps every link inside the frame, and an older console never sends one. No
message grants access, and neither side needs a version bump to tolerate the
other.

## Consequences

- Adding a tool is one row in `plugin/src/tools.ts` plus the page that already
  exists on the site; the console entries, the routes and the advertised paths
  all follow. `plugin/extensions.test.ts` and `plugin/src/tools.test.ts` fail if
  an entry has no link, no route, or a route that disagrees with its link.
- A console route that has no entry is a 404 in the console, not a silently
  home-shaped page, because each route is exact rather than a wildcard.
- The site's pages are reachable at their own URLs and in the console; the
  chrome difference is cosmetic and reversible, and a direct visit still gets
  the full site.
- Hiding the chrome is a guess made from framing alone, and a console with no
  entries therefore shows a frame without the site's navigation for the moment
  before `data-standalone-chrome` lands. That is the price of a flash-free
  frame; the reveal is the part that keeps the guess from being final.
- An older bundle that lists no entries keeps today's behaviour: the site's own
  sidebar stays, and links move the frame rather than the console. Nothing
  breaks, and upgrading the plugin is what gains the console-owned navigation.
- A tool the console does not expose stays reachable from the site's own home
  page: that card is not an entry, so it moves the frame and the console stays
  on Home. Hiding the card instead would make the console's thin list decide
  what the site may offer a visitor, and the pages are the same in both
  contexts. Costings pages are withheld from the console until a pricing
  service exists; the page itself already reports that it is unconfigured.
- The dashboard's route element is keyed by extension identifier in the
  versions examined, which is what remounts the page on a route change. The
  plugin does not depend on that: it also listens for `popstate`, so a console
  that preserves the instance still moves the frame.
- `minHeight: 480` and the `calc(100dvh - 120px)` height are a console layout
  assumption, not a contract. A different shell inset would show as a gap or a
  scrollbar rather than a broken page.

## Alternatives considered

- **Keep one wildcard entry and rebuild the site's sidebar inside the frame.**
  Rejected: it is the arrangement that produced two navigations, and it puts a
  second product's menu inside the console's content area.
- **Serve a `navigate` message that carries a full URL.** Rejected: the console
  would render an address supplied by a framed page. A path from an advertised
  list is the narrower grant.
- **Carry the path list on the capability reply as a new field.** Rejected
  after review: both sides validate that reply strictly, so the extra field
  would fail the handshake of every site that had not been upgraded, and
  deployment controls would disappear until it was. Navigation travels in its
  own message, which an older page simply ignores.
- **Detect framing before the first paint and hide immediately.** Rejected as
  the rule: it is flash-free, but it removes the site's only navigation for a
  console that has no entries to replace it with. Framing is a fact about the
  document; having a navigation is a fact about the console, and only the
  handshake knows both.
- **Rely on `Sec-Fetch-Dest` to hide chrome server-side.** Rejected: it is
  flash-free, but it forces dynamic rendering onto pages that are currently
  static (the documentation, for one) and still leaves in-frame navigation to
  decide presentation per request.
- **Register a catch-all console route and navigate the frame internally.**
  Rejected: the route component would not remount on subpath changes, so the
  console URL and the frame would disagree, and a subpage would highlight the
  wrong entry — the same dishonesty in a different place.
- **Have the site detect the console by hostname or query string.** Rejected:
  the allow-list and the handshake are the only things that identify a
  dashboard. A presentation attribute may be set by framing alone; authority
  may not.
