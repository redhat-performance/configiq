# SPDX-License-Identifier: Apache-2.0

"""Which pricing sources this deployment may reach.

`AICOSTINGS_SCRAPERS` says how much of the public internet the process may use:

  all      scrape every configured provider (the default), which is what an
           install with egress does;
  curated  serve only the catalogues that ship in the image — curated model
           overrides, the curated offer catalogue and the hardware cost seed —
           make no outbound request at all, and replace what a previous mode
           left in the store rather than serving it alongside; or
  none     refresh nothing and serve whatever the store already holds, for a
           replica that shares a cache another deployment fills. A fresh store
           stays empty: nothing in this mode writes to it.

An unrecognised value stops the process at start-up instead of falling back to
the default: a typo in an air-gapped install must not quietly start scraping.
"""

from __future__ import annotations

import os

SCRAPERS_ENV = "AICOSTINGS_SCRAPERS"
SCRAPER_MODES = ("all", "curated", "none")
DEFAULT_MODE = "all"


def scrape_mode() -> str:
    """The configured mode, or raise if it is not one this service knows."""
    raw = os.environ.get(SCRAPERS_ENV, "").strip().lower()
    if not raw:
        return DEFAULT_MODE
    if raw not in SCRAPER_MODES:
        raise ValueError(
            f"{SCRAPERS_ENV}={raw!r} is not one of {', '.join(SCRAPER_MODES)}"
        )
    return raw
