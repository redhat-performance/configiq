{{- define "configiq-plugin.recipes" -}}
{{- printf "%s-recipes" (include "configiq-plugin.fullname" . | trunc 55 | trimSuffix "-") -}}
{{- end -}}

{{/*
The recipes image, stated by the install. Nothing here is inherited: see values.
*/}}
{{- define "configiq-plugin.recipesImage" -}}
{{- $image := .Values.recipes.image -}}
{{- if $image.digest -}}
{{- printf "%s@%s" $image.repository $image.digest -}}
{{- else if $image.tag -}}
{{- printf "%s:%s" $image.repository $image.tag -}}
{{- else -}}
{{- fail "recipes.image.tag or recipes.image.digest is required when recipes.enabled is true: name the aimanifests release this console may offer deployments from" -}}
{{- end -}}
{{- end -}}

{{- define "configiq-plugin.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "configiq-plugin.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "configiq-plugin.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "configiq-plugin.labels" -}}
helm.sh/chart: {{ include "configiq-plugin.chart" . }}
{{ include "configiq-plugin.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: configiq
{{- end -}}

{{- define "configiq-plugin.selectorLabels" -}}
app.kubernetes.io/name: {{ include "configiq-plugin.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "configiq-plugin.image" -}}
{{- if .Values.image.digest -}}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest -}}
{{- else -}}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) -}}
{{- end -}}
{{- end -}}

{{/*
The framed site: an exact HTTPS origin, and required.

The page compares this origin byte for byte against the origin the browser
reports for the frame, and the browser reports a canonical origin: a lowercase
host, without the default port. A value that differs from its own canonical form
therefore fails after install, inside the console, so it is refused here. The
refusal names the value for the same reason: the alternative is a page that says
it could not read its site.
*/}}
{{- define "configiq-plugin.siteUrl" -}}
{{- $value := .Values.siteUrl | default "" | toString -}}
{{- if not $value -}}
{{- fail "siteUrl is required: set it to the exact HTTPS origin of the ConfigIQ site this plugin frames, for example --set siteUrl=https://configiq.apps.example.com" -}}
{{- end -}}
{{- $url := urlParse $value -}}
{{- if ne (get $url "scheme") "https" -}}
{{- fail (printf "siteUrl must be an https origin, got %q" $value) -}}
{{- end -}}
{{- if not (get $url "host") -}}
{{- fail (printf "siteUrl must name a host, got %q" $value) -}}
{{- end -}}
{{- if or (get $url "opaque") (get $url "userinfo") (get $url "path") (get $url "query") (get $url "fragment") -}}
{{- fail (printf "siteUrl must be an exact origin, with no path, query, fragment or credentials, got %q" $value) -}}
{{- end -}}
{{- if not (hasPrefix "https://" $value) -}}
{{- fail (printf "siteUrl must be written as https://, got %q: the browser compares lowercase origins" $value) -}}
{{- end -}}
{{- $host := get $url "host" -}}
{{- if ne $host (lower $host) -}}
{{- fail (printf "siteUrl's host must be lowercase, got %q: the browser reports a lowercase origin, so this would never match the frame" $value) -}}
{{- end -}}
{{- if hasSuffix ":443" $host -}}
{{- fail (printf "siteUrl must not state the default port, got %q: the browser drops :443 from the origin it reports" $value) -}}
{{- end -}}
{{- if regexMatch "[^\\x21-\\x7e]" $host -}}
{{- fail (printf "siteUrl's host must be plain ASCII, got %q: an internationalised name is not the origin the browser reports" $value) -}}
{{- end -}}
{{- $value -}}
{{- end -}}
