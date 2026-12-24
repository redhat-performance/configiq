# Using ConfigIQ in a dashboard

ConfigIQ can run on its own or inside a dashboard console as a community
plugin. The tools, inputs and results are the same either way. What changes is
who supplies the navigation and whether the page can reach a cluster.

## Navigation

The dashboard owns the navigation. ConfigIQ appears under **Community plugins →
ConfigIQ**, with one entry per tool: Home, Recommend sizing, Recipes, Predict
performance, KV cache calculator, Saved results, Simulator scorecard, Hybrid
savings, GPU explorer, Settings, Cost sources and Documentation.

The page draws no second header or menu inside the frame. A link from one
ConfigIQ tool to another moves the dashboard, so the browser's back button and
the console's own route stay in step. A link to a documentation subpage, an
anchor, or a link carrying state in the query stays inside the page, so the
console URL does not change while you read.

## The Deploy control

A completed result on Recommend sizing or Predict performance shows one
**Deploy** control in its header, and Recommend sizing also offers it per
frontier row. Opening it starts the same review flow wherever you are:

1. Choose the project to deploy into. The dialog lists the projects you are
   allowed to use; it does not ask you to load them.
2. State what ConfigIQ cannot derive: the model location in a form the selected
   target accepts, optionally a resource name, an image you have verified, and
   any node labels, CPU or host memory each replica needs.
3. **Review deployment** asks the service to render the Kubernetes object from
   the evaluated limits and the assumptions you entered. Review the manifest,
   warnings and assumptions.
4. Acknowledge the manifest and choose **Create deployment**. ConfigIQ creates
   exactly that object; it never patches an existing resource or retries on its
   own.
5. Creation returns a resource name and UID, not a readiness claim. Use
   **Refresh deployment status** to read the conditions.

**Download files** produces the same bundle without creating anything, for a
reader who would rather apply it themselves.

The deployment runs as you, through the dashboard's own Kubernetes proxy. The
page holds no token, and the plugin cannot grant a permission the dashboard user
does not already have.

## If the Deploy control is not there

A dashboard may frame ConfigIQ without offering deployments, and the page then
shows no cluster control at all. That is deliberate: the control appears only
after the dashboard confirms that it can reach the Kubernetes API for this user,
that the user can list projects, and that the user may create and read the
target resource in at least one of them. A missing control is not a disabled
button and not a browser problem. Ask the dashboard administrator whether that
dashboard offers deployments and whether the site lists the dashboard's origin.

The dashboard does not test whether the deployment service can render your
result; the framing page asks the service when you press **Review deployment**.
A renderer that is down or refuses the layout therefore looks different: you get
the Deploy control, and the dialog says why it cannot continue.

Whether the deployment can render a download does not turn the framed control
on or off. That decides the **Download** offered when ConfigIQ runs on its own;
the dashboard's reply controls the cluster action.

## Starting values and saved preferences

A dashboard can give framed pages different starting assumptions from the same
site visited directly — for example a simulator or deployment target. Those are
defaults only:

- A value you have saved always wins.
- A configured simulator applies only if the catalog still lists it.
- A configured deployment target applies only while that target is offered and
  marked available.

A shared link is unaffected. It carries the view it describes, and opening that
link directly still works; only the deployment control depends on the dashboard.

## Theme

The page follows your ConfigIQ color scheme — System, Light or Dark — as stored
in this browser, falling back to the operating system preference. The dashboard
supplies the surrounding chrome. Set the scheme from the masthead on a
standalone visit if you want a change that persists into the framed page.

## Documentation

The console's **Documentation** entry opens the same pages as `/docs` on the
public site, because it is the same rendered documentation — nothing is
dashboard-specific. Two things change while you are framed:

- The console holds one entry, **Documentation**. Moving between pages — an
  index card, a link in the text, the previous/next links at the bottom —
  stays inside the frame, so the dashboard's URL stays on `Documentation`. A
  console reload opens the index again.
- Guides that are kept in the repository rather than the in-app index — the
  site and plugin charts, the deployment contract — are linked by their full
  GitHub address and open in a new tab.

Subpages and anchors do not move the console, so the console route is not a
link to the page you are reading; share a page by its address on the site
instead.

## Versions

A framed page names what is running in a compact strip along the bottom edge:
the ConfigIQ site version and short commit, the dashboard plugin's bundle version
when the plugin reports one, and each simulator's release. Standalone, the same
site and simulator lines sit at the bottom of the navigation sidebar, which the
dashboard hides.

The plugin line comes from the bundle the browser is running, not from the chart
that installed the workload, so it can differ from an install's chart version. A
plugin that predates version reporting leaves the line out rather than showing
the site's version twice.

## Where to read more

- [Settings and simulators](settings.md): simulator, backend and target
  choices, and how shared links behave.
- [REST API](api.md): the same requests the page makes, if you want to script
  them.
- [Model and GPU caveats](model-gpu-caveats.md): what a result does and does not
  promise.
