"use client";

import React from "react";
import {
  Page,
  PageSidebar,
  PageSidebarBody,
  PageToggleButton,
  Masthead,
  MastheadMain,
  MastheadBrand,
  MastheadContent,
  MastheadToggle,
  Nav,
  NavList,
  NavItem,
} from "@patternfly/react-core";
import BarsIcon from "@patternfly/react-icons/dist/esm/icons/bars-icon";
import BookOpenIcon from "@patternfly/react-icons/dist/esm/icons/book-open-icon";
import GithubIcon from "@patternfly/react-icons/dist/esm/icons/github-icon";
import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  HomeIcon,
  BoltIcon,
  CalculatorIcon,
  SlidersHIcon,
  CubesIcon,
  HistoryIcon,
  RouteIcon,
  CogIcon,
  DatabaseIcon,
  ChartBarIcon,
  ChartLineIcon,
  ListIcon,
  ClipboardCheckIcon,
} from "@patternfly/react-icons";
import { VersionFooter } from "@/components/layout/VersionFooter";
import { useEmbed } from "@/contexts/EmbedContext";
import { HybridSavingsIcon } from "@/components/layout/tool-icons";
import { useSettings } from "@/contexts/SettingsContext";
import { useCatalog } from "@/lib/hooks/useCatalog";
import { useCapabilities } from "@/lib/hooks/useCapabilities";
import { PageTourProvider } from "@/components/help/PageTourProvider";
import { HelpMenu } from "@/components/help/HelpMenu";
import { ThemeToggle } from "@/components/layout/ThemeToggle";
import { useTheme } from "@/contexts/ThemeContext";

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const { costingsEnabled } = useSettings();
  const { simulators } = useCatalog();
  const capabilities = useCapabilities();
  const { canControlTheme } = useTheme();
  const { paths, pluginVersion, recipes } = useEmbed();

  const masthead = (
    <Masthead display={{ default: 'inline' }} style={{ backgroundColor: "#1a1a1a", borderBottom: "1px solid #2d2d2d" }}>
      <MastheadMain>
        <MastheadToggle>
          <PageToggleButton
            variant="plain"
            aria-label="Navigation"
            id="nav-toggle"
            style={{ width: 44, height: 44, padding: 8 }}
          >
            <BarsIcon color="white" style={{ width: 24, height: 24 }} />
          </PageToggleButton>
        </MastheadToggle>
        <MastheadBrand>
          <Link
            href="/"
            style={{
              textDecoration: "none",
              display: "flex",
              alignItems: "center",
              gap: 12,
              padding: "0 1rem",
            }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/config-iq-logo.svg" alt="" width={42} height={42} aria-hidden="true" />
            <span
              style={{
                fontFamily: "var(--font-display)",
                fontWeight: 700,
                fontSize: "1.5rem",
                color: "white",
                letterSpacing: "-0.02em",
              }}
            >
              Config<span style={{ color: "#4dabf7" }}>IQ</span>
            </span>
            <span style={{
              fontSize: '0.75rem',
              fontWeight: 500,
              color: 'rgba(255,255,255,0.5)',
              letterSpacing: '0.01em',
              marginLeft: 16,
            }}>LLM inference sizing</span>
          </Link>
        </MastheadBrand>
      </MastheadMain>
      <MastheadContent>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginLeft: 'auto' }}>
          <ThemeToggle />
          <HelpMenu />
          <a href="https://github.com/redhat-performance/configiq" target="_blank" rel="noopener" aria-label="GitHub repository" style={{ color: 'rgba(255,255,255,0.7)', display: 'flex', padding: 8 }}>
            <GithubIcon style={{ width: 21, height: 21 }} />
          </a>
        </div>
      </MastheadContent>
    </Masthead>
  );

  const navItemStyle = (isActive: boolean) => ({
    display: 'flex',
    alignItems: 'center',
    gap: '10px',
    fontSize: '14.5px',
    fontWeight: 500,
    fontFamily: 'var(--font-display)',
    color: isActive ? '#ffffff' : 'rgba(255,255,255,0.85)',
    backgroundColor: isActive ? '#0066cc' : 'transparent',
    padding: '9px 16px',
    textDecoration: 'none',
    borderBottom: 'none',
  });

  const iconStyle = { width: '15px', height: '15px' };

  const NavItemWithIcon = ({
    icon: Icon,
    label,
    href,
    isActive
  }: {
    icon: any;
    label: string;
    href: string;
    isActive: boolean;
  }) => (
    <NavItem
      isActive={isActive}
      to={href}
      component={(props: any) => (
        <Link {...props} style={navItemStyle(isActive)}>
          <Icon style={iconStyle} />
          <span>{label}</span>
        </Link>
      )}
    />
  );

  const groupLabelStyle = {
    padding: '12px 16px 3px',
    fontSize: '11px',
    fontWeight: 600,
    letterSpacing: '0.08em',
    textTransform: 'uppercase' as const,
    color: 'rgba(255,255,255,0.55)',
    fontFamily: 'var(--font-display)',
  };

  const sidebar = (
    <PageSidebar
      style={{
        backgroundColor: "#1a1a1a",
        borderRight: "1px solid #2d2d2d",
      }}
    >
      <PageSidebarBody>
        <Nav aria-label="Main navigation" style={{
          '--pf-v6-c-nav__link--after--BorderColor': 'transparent',
          '--pf-v6-c-nav__link--after--BorderWidth': '0'
        } as React.CSSProperties}>
          <NavList style={{
            '--pf-v6-c-nav__item--after--BorderColor': 'transparent',
            '--pf-v6-c-nav__item--after--BorderWidth': '0'
          } as React.CSSProperties}>
            <NavItemWithIcon
              icon={HomeIcon}
              label="Overview"
              href="/"
              isActive={pathname === "/"}
            />

            <div style={groupLabelStyle}>ESTIMATE</div>

            <NavItemWithIcon
              icon={SlidersHIcon}
              label="Recommend sizing"
              href="/recommend"
              isActive={pathname === "/recommend"}
            />
            {/* Only a deployment that can show recipes has a page to go to: a console
                that offered matching, or one with a recipes service to browse. A
                reader anywhere else is not shown a link that leads nowhere. */}
            {(recipes || capabilities.recipes.available) && (
              <NavItemWithIcon
                icon={BookOpenIcon}
                label="Recipes"
                href="/recipes"
                isActive={pathname === "/recipes"}
              />
            )}
            <NavItemWithIcon
              icon={BoltIcon}
              label="Predict performance"
              href="/predict"
              isActive={pathname === "/predict"}
            />
            <NavItemWithIcon
              icon={CalculatorIcon}
              label="KV cache calculator"
              href="/kv-cache"
              isActive={pathname === "/kv-cache"}
            />
            <NavItemWithIcon
              icon={ListIcon}
              label="Saved results"
              href="/compare"
              isActive={pathname === "/compare"}
            />
            {false && <NavItemWithIcon
              icon={HistoryIcon}
              label="History"
              href="#"
              isActive={false}
            />}

            <div style={groupLabelStyle}>VALIDATION</div>

            <NavItemWithIcon
              icon={ClipboardCheckIcon}
              label="Simulator scorecard"
              href="/validation/scorecard"
              isActive={pathname === "/validation/scorecard"}
            />

            <NavItemWithIcon
              icon={ChartLineIcon}
              label="Benchmark comparison"
              href="/validation/compare"
              isActive={pathname === "/validation/compare"}
            />

            <div style={groupLabelStyle}>COSTINGS</div>

            {/* The page compares priced options, so it is only advertised when
                this deployment has a pricing service. An unanswered probe
                counts as available, so a degraded read keeps the link. */}
            {capabilities.costings.available && (
              <NavItemWithIcon
                icon={HybridSavingsIcon}
                label="Hybrid savings"
                href="/hybrid-savings"
                isActive={pathname === "/hybrid-savings"}
              />
            )}
            <NavItemWithIcon
              icon={ChartBarIcon}
              label="GPU explorer"
              href="/gpu-explorer"
              isActive={pathname === "/gpu-explorer"}
            />
            {costingsEnabled && (
              <>
                <NavItemWithIcon
                  icon={CubesIcon}
                  label="Cluster cost"
                  href="/cluster-cost"
                  isActive={pathname === "/cluster-cost"}
                />
                <NavItemWithIcon
                  icon={RouteIcon}
                  label="Routing economics"
                  href="/routing"
                  isActive={pathname === "/routing"}
                />
              </>
            )}

            <div style={groupLabelStyle}>SYSTEM</div>

            <NavItemWithIcon
              icon={CogIcon}
              label="Settings"
              href="/settings"
              isActive={pathname === "/settings"}
            />
            <NavItemWithIcon
              icon={DatabaseIcon}
              label="Cost sources"
              href="/sources"
              isActive={pathname === "/sources"}
            />
            <NavItemWithIcon
              icon={BookOpenIcon}
              label="Documentation"
              href="/docs"
              isActive={pathname.startsWith("/docs")}
            />
          </NavList>
        </Nav>

        <VersionFooter
          variant="sidebar"
          simulators={simulators}
          pluginVersion={pluginVersion}
        />
      </PageSidebarBody>
    </PageSidebar>
  );

  return (
    <PageTourProvider>
      <Page
        masthead={masthead}
        sidebar={sidebar}
        isManagedSidebar
        defaultManagedSidebarIsOpen={true}
        isContentFilled
        className={canControlTheme ? undefined : "gc-embedded"}
      >
        {children}
        {/* The sidebar carries this standalone, but a dashboard hides it. The
            strip appears only with an offered path, which is the same condition
            that keeps the site's own chrome hidden: no offer means the footer
            comes back and a second version line would duplicate it. */}
        {paths.length > 0 && (
          <VersionFooter
            variant="framed"
            simulators={simulators}
            pluginVersion={pluginVersion}
          />
        )}
      </Page>
    </PageTourProvider>
  );
}
