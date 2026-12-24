"use client";
import {
  PageSection,
  Content,
  Grid,
  GridItem,
  Card,
  CardBody,
  CardTitle,
  Button,
} from "@patternfly/react-core";
import {
  BookOpenIcon,
  ChartBarIcon,
  SlidersHIcon,
  CalculatorIcon,
  RouteIcon,
  BoltIcon,
  CubesIcon,
} from "@patternfly/react-icons";
import Link from "next/link";
import { useSettings } from "@/contexts/SettingsContext";
import { useEmbed } from "@/contexts/EmbedContext";
import { useCapabilities } from "@/lib/hooks/useCapabilities";
import { HybridSavingsIcon } from "@/components/layout/tool-icons";
import styles from "./page.module.css";

interface ToolCard {
  title: string;
  description: string;
  href: string;
  icon: React.ReactNode;
  /**
   * Whether the page reads prices from a pricing service.
   *
   * Such a page is only offered when this deployment has one: without it the
   * comparison opens empty, and there is nothing here that could evaluate the
   * workload instead. The capability reply carries the reason, and Settings
   * shows it.
   */
  requiresPricing?: boolean;
  /**
   * Whether the page needs the recipes service. It is only offered when the
   * dashboard framing this page said it has one: elsewhere the page has nothing
   * to show, so a card for it would lead to an empty page.
   */
  requiresRecipes?: boolean;
}

const tools: ToolCard[] = [
  {
    title: "Recommend sizing",
    description:
      "Find the optimal GPU configuration for a workload target using the AISimulators engine.",
    href: "/recommend",
    icon: <SlidersHIcon />,
  },
  {
    title: "Recipes",
    description:
      "Browse published deployment recipes and benchmarks, and in a dashboard, match them to your cluster's approved hardware.",
    href: "/recipes",
    icon: <BookOpenIcon />,
    requiresRecipes: true,
  },
  {
    title: "Predict performance",
    description:
      "Estimate TTFT, TPOT, and throughput for your model and parallelism configuration.",
    href: "/predict",
    icon: <BoltIcon />,
  },
  {
    title: "KV cache calculator",
    description:
      "Calculate KV cache memory requirements for any model on supported GPU systems.",
    href: "/kv-cache",
    icon: <CalculatorIcon />,
  },
  {
    title: "Hybrid savings",
    description:
      "Model cost savings between cloud, on-premise, and hybrid GPU deployment strategies.",
    href: "/hybrid-savings",
    icon: <HybridSavingsIcon />,
    requiresPricing: true,
  },
  {
    title: "GPU explorer",
    description:
      "Compare GPUs across memory, throughput, and architecture generation.",
    href: "/gpu-explorer",
    icon: <ChartBarIcon />,
  },
];

const costingsTools = [
  {
    title: "Cluster cost",
    description:
      "Compare cloud, on-premise, and hybrid infrastructure costs for GPU clusters.",
    href: "/cluster-cost",
    icon: <CubesIcon />,
  },
  {
    title: "Routing economics",
    description:
      "Analyze request routing between model tiers to optimize cost vs quality tradeoffs.",
    href: "/routing",
    icon: <RouteIcon />,
  },
];

export default function HomePage() {
  const { costingsEnabled } = useSettings();
  const capabilities = useCapabilities();
  const { recipes } = useEmbed();
  // An unanswered probe counts as available, so a deployment whose capabilities
  // could not be read keeps its links; only a stated absence removes one. Recipes
  // are the other way round: they appear only when a console said it has them, or
  // this deployment said it has a recipes service to browse.
  const pricedTools = tools.filter(
    (tool) => (capabilities.costings.available || tool.requiresPricing !== true)
      && (recipes !== null || capabilities.recipes.available || tool.requiresRecipes !== true),
  );
  const visibleTools = costingsEnabled ? [...pricedTools, ...costingsTools] : pricedTools;

  return (
    <>
      <PageSection>
        <div className={styles.header}>
          {/* The dashboard sets a product mark beside the page title. The
              standalone site already carries the logo in its masthead, so this
              copy appears only while the document is framed. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            className={styles.logo}
            data-testid="overview-logo"
            src="/config-iq-logo.svg"
            alt=""
            aria-hidden="true"
            width={40}
            height={40}
          />
          <div className={styles.copy}>
            <h1 className="gc-page-title">ConfigIQ</h1>
            <Content>
              <Content component="p">
                LLM inference sizing, GPU comparison, and cost modeling for
                engineers and infrastructure teams.
              </Content>
              <Content component="small" style={{ fontStyle: "italic" }}>
                A free community service, provided as-is without warranty. All
                results are best-effort estimates for planning, not guarantees of
                real-world performance.
              </Content>
            </Content>
          </div>
        </div>
      </PageSection>

      <PageSection>
        <Content>
          <dl className={styles.questions}>
            <dt>
              <strong>What performance will I get?</strong>
            </dt>
            <dd>
              <Link href="/predict">Predict performance</Link> takes a model, GPU,
              and parallelism you already have and estimates TTFT, TPOT, and
              throughput.
            </dd>
            <dt>
              <strong>What should I buy?</strong>
            </dt>
            <dd>
              <Link href="/recommend">Recommend sizing</Link> starts from latency
              and throughput targets and searches for GPU count, tensor and
              pipeline parallelism, and replicas.
            </dd>
            <dt>
              <strong>Will the model fit?</strong>
            </dt>
            <dd>
              <Link href="/kv-cache">KV cache calculator</Link> estimates memory
              and KV headroom for a model and workload shape.
            </dd>
          </dl>
          <Content component="p">
            A complete comparison, including REST endpoints and MCP tools, is in{" "}
            <Link href="/docs/user-scenarios">User scenarios</Link>.
          </Content>
        </Content>
      </PageSection>

      <PageSection>
        <Grid hasGutter md={6} xl={4}>
          {visibleTools.map((tool) => (
            <GridItem key={tool.href}>
              <Card isFullHeight isClickable>
                <CardTitle>
                  <span style={{ marginRight: "0.5rem" }}>{tool.icon}</span>
                  {tool.title}
                </CardTitle>
                <CardBody>
                  <Content>
                    <Content component="p">{tool.description}</Content>
                  </Content>
                  <br />
                  <Button
                    variant="link"
                    isInline
                    component={(props) => <Link href={tool.href} {...props} />}
                  >
                    Open tool →
                  </Button>
                </CardBody>
              </Card>
            </GridItem>
          ))}
        </Grid>
      </PageSection>
    </>
  );
}
