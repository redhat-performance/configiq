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

The browser compares this origin byte for byte against every message the frame
sends, so a trailing slash, a path or a lookalike host is a broken install
rather than a value to tidy up. The refusal names the value because the failure
otherwise shows up as an empty page inside the console.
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
{{- $value -}}
{{- end -}}
