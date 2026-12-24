# Recipes

A recipe is a published deployment for one model on one kind of hardware, with
the benchmark results measured for it. **Recipes** matches them to the hardware
your cluster's administrator has approved, shows the evidence behind each, and,
where your account allows it, creates the deployment.

The page appears where there is a recipes service to read: in a dashboard whose
administrator has installed it, and on a ConfigIQ site that has one configured.
Everywhere else it is absent, not disabled: there is nothing to show without that
service, and the navigation does not offer a link that goes nowhere. If the
dashboard lists **Recipes** but the page says recipes are not available, the
service is not installed for this console, or your account may not use it. Ask
your administrator.

The page does what its service can do. In a dashboard that offers matching it
matches recipes to your cluster's approved hardware, as the next sections
describe. Without matching, it lists the recipes as published, as
[browsing without a cluster](#browsing-without-a-cluster) describes.

## Finding a recipe

1. **Choose a model.** Search by name, repository or family. Each card says how
   many recipes and benchmark runs the catalog has for it.
2. **Choose approved hardware.** These are the node classes your administrator
   approved. Recipes are matched to the class you pick, and never to hardware
   that was not approved. With one class it is chosen for you.
3. **Choose a project**, if deploying is available to you. The list holds only
   projects the service is set up for and you may create deployments in.
4. **Find recipes.**

Recipes the service suggests for the hardware come first. Each card says whether
it is compatible, compatible with warnings or not usable here, and why, in the
adapter's own words. **Placement constraints** let you require a zone, rack or
affinity that your hardware export captured.

## Reading the evidence

Each recipe shows the benchmark runs published for it. A run is labelled by the
workload it measured, and its numbers are shown with what qualifies them:

- **The platform** it was measured on, when that is not your cluster's release.
- **How complete the sweep was.** A smoke run or a short sweep keeps its table of
  measurements but has no graph.
- **Whether the configuration was proven to be the recipe's.** A figure from an
  unproven configuration says so, with or without a sweep.

Treat a number whose qualifier you cannot accept as a hint, not a promise. Links
to the recipe and to each run open the exact files Playbooks published, at the
revision the catalog was built from.

## Deploying a recipe

**Deploy** appears only when the service says the recipe can be deployed here:
it is suggested for your hardware, it is for the release your cluster runs, a live
review of your cluster's approved hardware is available, and your account may
create deployments in a project the service covers. When any of that is missing
there is no button, and the page says what is missing.

1. Set the project, a name, and where the model is read from. These and the
   display name and description are the only fields you may change.
2. **Review deployment.** The service produces the manifest for your approved
   hardware. The dashboard then checks it as you, with a server-side dry run and
   strict validation.
3. Read what the review shows: what to check first (where the weights come from,
   secrets the project must hold, whether the image is pinned, how long startup is
   allowed), what was verified, what differs from the recipe, and the YAML.
4. Confirm, and **Create deployment**. Just before it is created, the review is
   made again with the digest you saw. If the approved hardware, a warning or the
   manifest changed in the meantime, nothing is created and you review again.

A deployment that was created is not yet ready. Use **Refresh deployment status**,
or follow it in the dashboard.

## Recipes for other releases

A recipe for a **newer** release than your cluster runs cannot be deployed from
here: it has not been adapted to your cluster. You can read it and download its
manifest as published. A recipe for an **older** release is listed with the
adapter's warnings and cannot be deployed from here either. Both are off until you
turn them on in [Settings](settings.md#recipes), for this browser only.

## Customizing

**Customize sizing** opens [Recommend sizing](user-scenarios.md) on the recipe's
checkpoint, so you can size it for your own workload. Nothing else crosses to the
sizing page: no project, hardware name or credential.

## Browsing without a cluster

On a site with no cluster to match to, **Recipes** lists what has been published.
There is no approved hardware, no project and no verdict, so nothing here says a
recipe is compatible, recommended or deployable. It says what each recipe is and
what it was written for, and shows the evidence behind it.

1. **Choose a model**, or search by name, repository or family.
2. Narrow by **GPU model** and **Platform release** if you want to. Each list is
   everything the catalog holds, so you can switch to another. A recipe for another
   accelerator is hidden while one is chosen, not because it would not run
   somewhere, but because you asked to see one.
3. Read each recipe's configuration, serving arguments, notes and benchmark
   results. The evidence is labelled as it is when matching.

**Download manifest** saves the manifest as the recipe published it, after the
service has checked it against the digest the catalog records. It is not adapted
to your hardware, so read it, and change the model location, before you apply it.
A recipe whose manifest is withheld, because its image is a private pre-release
placeholder or because it could not be verified, says why and has no download.
**Source manifest · as published** shows the same text without saving it.

## What this page does not do

It does not scan your cluster; the approved hardware comes from an export that
your administrator controls. It does not deploy to a project you cannot create in,
and it does not offer a deployment the service cannot adapt. A shared link to this
page is not offered, because the hardware and projects it names mean nothing on
another cluster.
