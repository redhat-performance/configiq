{{- define "configiq.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "configiq.fullname" -}}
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

{{- define "configiq.siteName" -}}
{{- /* Reserve "-site" (5) before truncating, so a maximum-length fullname
       still carries the suffix and cannot collide with the sizing service. */ -}}
{{- printf "%s-site" (include "configiq.fullname" . | trunc 58 | trimSuffix "-") -}}
{{- end -}}

{{- define "configiq.aisimulatorsName" -}}
{{- /* Reserve "-aisimulators" (13) for the same reason. */ -}}
{{- printf "%s-aisimulators" (include "configiq.fullname" . | trunc 50 | trimSuffix "-") -}}
{{- end -}}

{{- define "configiq.aicostingsName" -}}
{{- /* Reserve "-aicostings" (11) for the same reason. */ -}}
{{- printf "%s-aicostings" (include "configiq.fullname" . | trunc 52 | trimSuffix "-") -}}
{{- end -}}

{{- define "configiq.valkeyName" -}}
{{- /* Reserve "-valkey" (7) for the same reason. */ -}}
{{- printf "%s-valkey" (include "configiq.fullname" . | trunc 56 | trimSuffix "-") -}}
{{- end -}}

{{- define "configiq.valuesShape" -}}
{{- /* A release created before the pricing workloads existed has neither block
       in its stored values, and `helm upgrade --reuse-values` discards the new
       chart's defaults instead of adopting them. Fail with the command that
       works rather than a nil-pointer from a template that reads the block. */ -}}
{{- if or (not (hasKey .Values "aicostings")) (not (hasKey .Values "valkey")) -}}
{{- fail "this chart added aicostings and valkey values, and --reuse-values does not adopt new chart defaults: upgrade with --reset-then-reuse-values (Helm 3.14 or later), or pass both blocks with --set" -}}
{{- end -}}
{{- end -}}

{{- define "configiq.costingsStore" -}}
{{- /* aicostings connects to its store at start-up and cannot serve without
       one, so refuse the values instead of crash-looping a pod that can never
       become ready. A Secret can carry the URL: its key is referenced
       explicitly, because an envFrom key would be shadowed by the bundled one. */ -}}
{{- if and .Values.aicostings.enabled (not .Values.valkey.enabled) (not .Values.aicostings.valkeyUrl) (not .Values.aicostings.existingSecret) -}}
{{- fail "aicostings needs a store: set valkey.enabled=true, aicostings.valkeyUrl, or aicostings.existingSecret carrying a VALKEY_URL key" -}}
{{- end -}}
{{- end -}}

{{- define "configiq.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "configiq.labels" -}}
helm.sh/chart: {{ include "configiq.chart" . }}
app.kubernetes.io/part-of: configiq
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "configiq.image" -}}
{{- $root := .root -}}
{{- $image := .image -}}
{{- if $image.digest -}}
{{- printf "%s@%s" $image.repository $image.digest -}}
{{- else -}}
{{- printf "%s:%s" $image.repository (default $root.Chart.AppVersion $image.tag) -}}
{{- end -}}
{{- end -}}
