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
