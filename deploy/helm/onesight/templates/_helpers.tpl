{{- define "onesight.fullname" -}}
{{- $name := printf "%s-%s" .Release.Name .Chart.Name }}
{{- if contains .Chart.Name .Release.Name }}{{ $name = .Release.Name }}{{ end }}
{{- $name | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "onesight.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "onesight.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "onesight.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "onesight.image" -}}
{{- with .Values.image.digest }}
{{- if not (regexMatch "^sha256:[0-9a-f]{64}$" .) }}{{ fail "image.digest is as sha256: and 64 hexadecimal digits." }}{{ end }}
{{- printf "%s@%s" $.Values.image.repository . }}
{{- else }}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) }}
{{- end }}
{{- end }}

{{- define "onesight.domain" -}}
{{- if not (regexMatch "^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$" .Values.domain) }}{{ fail "Set domain to the address of onesight, as design.example.com, without https://." }}{{ end }}
{{- .Values.domain }}
{{- end }}

{{- define "onesight.updaterName" -}}
{{- printf "%s-updater" (include "onesight.fullname" . | trunc 38 | trimSuffix "-") }}
{{- end }}

{{/* Not the ones of the server, whose service must not reach these pods. */}}
{{- define "onesight.updaterSelectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}-updater
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/* Without the version: the updater can apply its own rights again only if nothing in them changes. */}}
{{- define "onesight.updaterLabels" -}}
{{ include "onesight.updaterSelectorLabels" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/* The pod of the updater, which takes the job, and the one of its Job. */}}
{{- define "onesight.updaterPod" -}}
{{- $root := .root -}}
{{- with $root.Values.imagePullSecrets }}
imagePullSecrets:
  {{- toYaml . | nindent 2 }}
{{- end }}
serviceAccountName: {{ include "onesight.updaterName" $root }}
enableServiceLinks: false
{{- if not .job }}
restartPolicy: Never
{{- end }}
securityContext:
  {{- toYaml $root.Values.podSecurityContext | nindent 2 }}
containers:
  - name: updater
    image: {{ include "onesight.image" $root | quote }}
    imagePullPolicy: {{ $root.Values.image.pullPolicy }}
    args: [{{ ternary "updater" "install-update" (not (empty .job)) | quote }}]
    env:
      # helm and cosign write there.
      - {name: HOME, value: /tmp}
      - {name: ONESIGHT_UPDATE_NAMESPACE, value: {{ $root.Release.Namespace | quote }}}
      - {name: ONESIGHT_UPDATE_NAME, value: {{ include "onesight.updaterName" $root | quote }}}
      {{- if .job }}
      - name: ONESIGHT_UPDATE_JOB
        value: {{ .job | quote }}
      {{- else }}
      - {name: ONESIGHT_UPDATE_RELEASE, value: {{ $root.Release.Name | quote }}}
      - {name: ONESIGHT_UPDATE_CHART, value: {{ $root.Values.selfUpdate.chart | quote }}}
      {{- end }}
      {{- with $root.Values.selfUpdate.env }}
      {{- toYaml . | nindent 6 }}
      {{- end }}
    securityContext:
      {{- toYaml $root.Values.securityContext | nindent 6 }}
    resources:
      {{- toYaml $root.Values.selfUpdate.resources | nindent 6 }}
    volumeMounts:
      - {name: tmp, mountPath: /tmp}
volumes:
  - name: tmp
    emptyDir: {}
{{- range $name := list "nodeSelector" "affinity" "tolerations" }}
{{- with index $root.Values $name }}
{{ $name }}:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end }}
{{- end }}

{{/* It is not of the release, so what it installs does not stop it. The updater ends its name and its version. */}}
{{- define "onesight.updateJob" -}}
apiVersion: batch/v1
kind: Job
metadata:
  name: {{ include "onesight.updaterName" . }}
  labels:
    {{- include "onesight.updaterSelectorLabels" . | nindent 4 }}
spec:
  backoffLimit: 0
  activeDeadlineSeconds: 1080
  ttlSecondsAfterFinished: 604800
  template:
    metadata:
      labels:
        app.kubernetes.io/name: {{ .Chart.Name }}-update
        app.kubernetes.io/instance: {{ .Release.Name }}
    spec:
      {{- include "onesight.updaterPod" (dict "root" . "job" "") | nindent 6 }}
{{- end }}
