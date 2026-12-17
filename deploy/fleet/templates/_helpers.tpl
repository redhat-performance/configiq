{{- define "configiq-fleet.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "configiq-fleet.fullname" -}}
{{- /* A CronJob name may be at most 52 characters (Kubernetes 1.27), shorter
       than the 63 the other kinds allow, and this helper names the CronJob. */ -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 52 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "configiq-fleet.name" .) | trunc 52 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "configiq-fleet.labels" -}}
app.kubernetes.io/name: {{ include "configiq-fleet.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{- define "configiq-fleet.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "configiq-fleet.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "configiq-fleet.channel" -}}
{{- $valid := list "dev" "release" "manual" -}}
{{- if not (has .Values.channel $valid) -}}
{{- fail (printf "channel %q is not one of %s" .Values.channel (join ", " $valid)) -}}
{{- end -}}
{{- end -}}

{{- define "configiq-fleet.schedule" -}}
{{- if .Values.schedule -}}
{{- .Values.schedule -}}
{{- else if eq .Values.channel "dev" -}}
*/5 * * * *
{{- else if eq .Values.channel "release" -}}
17 * * * *
{{- else -}}
0 0 1 1 *
{{- end -}}
{{- end -}}
