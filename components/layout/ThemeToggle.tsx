"use client";

import React from "react";
import { ToggleGroup, ToggleGroupItem, Tooltip } from "@patternfly/react-core";
import DesktopIcon from "@patternfly/react-icons/dist/esm/icons/desktop-icon";
import SunIcon from "@patternfly/react-icons/dist/esm/icons/sun-icon";
import MoonIcon from "@patternfly/react-icons/dist/esm/icons/moon-icon";
import { useTheme } from "@/contexts/ThemeContext";
import type { ColorScheme } from "@/lib/theme/color-scheme";

const OPTIONS: Array<{
  value: ColorScheme;
  label: string;
  Icon: React.ComponentType<{ className?: string }>;
}> = [
  { value: "system", label: "System color scheme", Icon: DesktopIcon },
  { value: "light", label: "Light color scheme", Icon: SunIcon },
  { value: "dark", label: "Dark color scheme", Icon: MoonIcon },
];

/**
 * Segmented System / Light / Dark control for the masthead.
 *
 * Rendered only when the app owns its color scheme; an embedding host keeps
 * its own theme control.
 */
export function ThemeToggle() {
  const { scheme, setScheme, canControlTheme } = useTheme();

  if (!canControlTheme) return null;

  return (
    <ToggleGroup
      aria-label="Color scheme"
      isCompact
      className="gc-theme-toggle"
    >
      {/* Below the masthead, not beside it: a right-hand tooltip covers the
          neighbouring icons. */}
      {OPTIONS.map(({ value, label, Icon }) => (
        <Tooltip
          key={value}
          content={label.replace(" color scheme", "")}
          position="bottom"
        >
          <ToggleGroupItem
            icon={<Icon />}
            aria-label={label}
            isSelected={scheme === value}
            onChange={() => setScheme(value)}
          />
        </Tooltip>
      ))}
    </ToggleGroup>
  );
}
