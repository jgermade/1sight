#!/bin/sh
# Installs, reinstalls, updates or uninstalls 1sight for the current user, as a program or in Docker, or in Kubernetes for several people.
#
#   curl -fsSL https://github.com/jgermade/1sight/releases/latest/download/setup.sh | sh
#
# Without questions:
#
#   curl -fsSL …/setup.sh | sh -s -- install --yes --directory ~/designs
#   curl -fsSL …/setup.sh | sh -s -- update --yes
#
# Your designs are never deleted.

set -eu

usage() {
  cat <<'EOF'
Usage: setup.sh [install|reinstall|update|uninstall] [options]

Without an action, it asks what to do.

  --method M         binary (default), docker or helm
  --directory DIR    where the designs are (default ~/designs)
  --port PORT        in 127.0.0.1 (default 4310)
  --version vX.Y.Z   that release, and not the latest
  --prefix DIR       binary: the program goes to DIR/bin (default ~/.local)
  --service          binary: start it with the session, with systemd
  --no-service       binary: do not
  --domain NAME      helm: the address, as design.example.com
  --namespace NAME   helm: where (default onesight)
  --ingress-class C  helm: creates an ingress of that class
  Its certificate, if the one that it finds in the cluster is not the right one:
  --tls-secret NAME        a Secret of the namespace
  --tls-issuer NAME        a ClusterIssuer of cert-manager
  --tls-certresolver NAME  a resolver of Traefik
  --letsencrypt            from Let's Encrypt, with cert-manager, which is installed if needed
  --no-tls                 none: TLS ends before the cluster
  -y, --yes          do not ask
EOF
}

REPO=jgermade/1sight
RELEASES="${ONESIGHT_RELEASES:-https://github.com/$REPO/releases}"
IMAGE=ghcr.io/jgermade/onesight
CONTAINER=onesight
CHART="${ONESIGHT_CHART:-oci://ghcr.io/jgermade/charts/onesight}"
RELEASE=onesight
UNIT="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/onesight.service"

ACTION='' METHOD='' DIRECTORY='' PORT='' VERSION='' SERVICE='' YES=''
DOMAIN='' NAMESPACE=onesight INGRESS_CLASS='' TLS='' TLS_NAME=''
CERT_MANAGER=v1.21.3
PREFIX="$HOME/.local"
WORK=''

if [ -t 2 ]; then BOLD=$(printf '\033[1m') RED=$(printf '\033[31m') PLAIN=$(printf '\033[0m'); else BOLD='' RED='' PLAIN=''; fi
say() { printf '%s\n' "$*" >&2; }
step() { say "$BOLD==>$PLAIN $*"; }
die() { say "${RED}error:$PLAIN $*"; exit 1; }
trap '[ -z "$WORK" ] || rm -rf "$WORK"' EXIT
trap 'exit 130' INT TERM

# The script itself can be coming through the standard input.
can_ask() { [ -z "$YES" ] && (: </dev/tty) 2>/dev/null; }
# ask QUESTION DEFAULT: prints the answer.
ask() {
  answer=''
  if can_ask; then
    printf '%s [%s]: ' "$1" "$2" >&2
    read -r answer </dev/tty || answer=''
  fi
  printf '%s' "${answer:-$2}"
}
is_name() { case "$1" in ''|*[!A-Za-z0-9._-]*|[._-]*|*[._-]) return 1 ;; esac; }
confirm() { case "$(ask "$1 (y/n)" "${2:-y}")" in [yY]*) ;; *) return 1 ;; esac; }

while [ $# -gt 0 ]; do
  case "$1" in
    install|reinstall|update|uninstall) ACTION=$1 ;;
    --method|--directory|--port|--version|--prefix|--domain|--namespace|--ingress-class|--tls-secret|--tls-issuer|--tls-certresolver)
      [ $# -ge 2 ] || die "$1 needs a value."
      case "$1" in
        --method) METHOD=$2 ;;
        --directory) DIRECTORY=$2 ;;
        --port) PORT=$2 ;;
        --version) VERSION=$2 ;;
        --prefix) PREFIX=$2 ;;
        --domain) DOMAIN=$2 ;;
        --namespace) NAMESPACE=$2 ;;
        --ingress-class) INGRESS_CLASS=$2 ;;
        --tls-*)
          [ -z "$TLS" ] || die "The certificate comes from one place only."
          TLS=${1#--tls-} TLS_NAME=$2
          is_name "$TLS_NAME" || die "\"$TLS_NAME\" is not a name for Kubernetes." ;;
      esac
      shift ;;
    --letsencrypt|--no-tls)
      [ -z "$TLS" ] || die "The certificate comes from one place only."
      case "$1" in --no-tls) TLS=none ;; *) TLS=letsencrypt ;; esac ;;
    --service) SERVICE=yes ;;
    --no-service) SERVICE=no ;;
    -y|--yes) YES=1 ;;
    -h|--help) usage; exit ;;
    *) usage >&2; die "There is no option \"$1\"." ;;
  esac
  shift
done
case "$METHOD" in ''|binary|docker|helm) ;; *) die "The method is binary, docker or helm." ;; esac
case "$PORT" in *[!0-9]*) die "\"$PORT\" is not a port." ;; esac
case "$VERSION" in ''|v[0-9]*) ;; [0-9]*) VERSION="v$VERSION" ;; *) die "\"$VERSION\" is not a version." ;; esac
case "$VERSION" in *[!A-Za-z0-9.-]*) die "\"$VERSION\" is not a version." ;; esac
for name in "$DOMAIN" "$NAMESPACE" "$INGRESS_CLASS"; do
  case "$name" in *[!a-z0-9.-]*|[.-]*|*[.-]) die "\"$name\" is not a name for Kubernetes." ;; esac
done
PROGRAM="$PREFIX/bin/onesight"

# What is installed

has_docker() { command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; }
in_container() { docker inspect --type container --format "$1" "$CONTAINER" 2>/dev/null; }
has_container() { has_docker && in_container '{{.Id}}' >/dev/null; }
has_systemd() { command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; }
has_cluster() { command -v helm >/dev/null 2>&1 && command -v kubectl >/dev/null 2>&1 && kubectl get --raw /version --request-timeout=5s >/dev/null 2>&1; }
release_version() { helm list --namespace "$NAMESPACE" --filter "^$RELEASE\$" --output json 2>/dev/null | sed -n 's/.*"app_version":"\([^"]*\)".*/\1/p'; }
installed() {
  if [ "$1" = binary ]; then
    [ -x "$PROGRAM" ] || return 1
    "$PROGRAM" --version 2>/dev/null | sed 's/^onesight /v/'
  elif [ "$1" = helm ]; then
    has_cluster || return 1
    version=$(release_version)
    [ -n "$version" ] && echo "$version"
  else
    has_container || return 1
    in_container '{{.Config.Image}}' | sed 's/.*://'
  fi
}

# Downloads

download() { curl -fsSL --proto '=https,file' --retry 3 -o "$2" "$1"; }

find_version() {
  [ -z "$VERSION" ] || return 0
  address=$(curl -fsSLI --proto '=https' -o /dev/null -w '%{url_effective}' "$RELEASES/latest") || die "There is no release of 1sight to install."
  VERSION=${address##*/}
  case "$VERSION" in v[0-9]*) ;; *) die "There is no release of 1sight to install." ;; esac
}

target() {
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64|Linux-amd64) echo x86_64-unknown-linux-gnu ;;
    Linux-aarch64|Linux-arm64) echo aarch64-unknown-linux-gnu ;;
    Darwin-arm64) echo aarch64-apple-darwin ;;
    *) return 1 ;;
  esac
}

digest() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }

# Only the workflow of releases of the repository can sign. Until 0.1.0 it had the other name.
SIGNER="^https://github\.com/jgermade/(onesight|1sight)/\.github/workflows/release\.yml@refs/(heads/main|tags/v[0-9.]+)\$"
check_signature() {
  if ! command -v cosign >/dev/null 2>&1; then
    say "    The checksums are right. To check who signed them too, install cosign."
    return 0
  fi
  download "$RELEASES/download/$VERSION/SHA256SUMS.txt.sigstore.json" "$WORK/bundle" || die "The release $VERSION has no signature."
  cosign verify-blob --bundle "$WORK/bundle" --certificate-identity-regexp "$SIGNER" \
    --certificate-oidc-issuer https://token.actions.githubusercontent.com "$WORK/sums" >/dev/null 2>&1 || die "The signature of the release $VERSION is not right. Nothing was installed."
}

install_program() {
  TARGET=$(target) || die "There is no program for $(uname -s) $(uname -m). Try --method docker."
  file="onesight-$VERSION-$TARGET.tar.gz"
  WORK=$(mktemp -d)
  step "Downloading 1sight $VERSION"
  download "$RELEASES/download/$VERSION/$file" "$WORK/$file" || die "The release $VERSION could not be downloaded."
  download "$RELEASES/download/$VERSION/SHA256SUMS.txt" "$WORK/sums" || die "The release $VERSION has no checksums."
  expected=$(awk -v file="$file" '$2 == file || $2 == "*" file { print $1 }' "$WORK/sums")
  if [ -z "$expected" ] || [ "$(digest "$WORK/$file")" != "$expected" ]; then die "What was downloaded is not what was released. Nothing was installed."; fi
  check_signature
  tar -xzf "$WORK/$file" -C "$WORK" onesight
  "$WORK/onesight" --version >/dev/null || die "The program does not work in this system. Try --method docker."
  mkdir -p "$PREFIX/bin"
  # In one step: the old one can be running.
  cp "$WORK/onesight" "$PROGRAM.new"
  chmod 755 "$PROGRAM.new"
  mv -f "$PROGRAM.new" "$PROGRAM"
}

# Running it

choose_place() {
  [ -n "$DIRECTORY" ] || DIRECTORY=$(ask "Where are the designs, or where will they be?" "$HOME/designs")
  # What is typed does not go through the shell.
  # shellcheck disable=SC2088
  case "$DIRECTORY" in '~') DIRECTORY=$HOME ;; '~/'*) DIRECTORY="$HOME/${DIRECTORY#??}" ;; esac
  case "$DIRECTORY" in *[:\"%\$\\]*|*'
'*) die "The directory cannot have any of : \" % \$ \\ in its name." ;; esac
  mkdir -p "$DIRECTORY"
  DIRECTORY=$(cd "$DIRECTORY" && pwd)
  PORT=${PORT:-4310}
}

wait_for_it() {
  tries=0
  until curl -fsS -o /dev/null "http://127.0.0.1:$PORT/" 2>/dev/null; do
    tries=$((tries + 1))
    [ "$tries" -lt 40 ] || die "1sight does not answer. Look at: $1"
    sleep 0.25
  done
  say ""
  say "1sight is at ${BOLD}http://127.0.0.1:$PORT/$PLAIN with the designs of $DIRECTORY"
}

set_service() {
  mkdir -p "$(dirname "$UNIT")"
  cat >"$UNIT" <<EOF
[Unit]
Description=1sight

[Service]
ExecStart="$PROGRAM" "$DIRECTORY" --home --port $PORT
Restart=on-failure

[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --quiet onesight
  systemctl --user restart onesight
  wait_for_it "journalctl --user -u onesight"
}

run_container() {
  step "Downloading $IMAGE:$VERSION"
  docker pull "$IMAGE:$VERSION" >&2 || die "The image could not be downloaded."
  # The old one stays until the new one can start.
  if has_container; then docker rm -f "$CONTAINER" >/dev/null; fi
  docker run -d --name "$CONTAINER" --init --restart unless-stopped --user "$(id -u):$(id -g)" \
    -p "127.0.0.1:$PORT:$PORT" -v "$DIRECTORY:/designs" \
    "$IMAGE:$VERSION" /designs --home --port "$PORT" >/dev/null || die "The container did not start."
  wait_for_it "docker logs $CONTAINER"
}

# With more options, or the values of the one that is there.
apply_chart() {
  step "Installing 1sight $VERSION in Kubernetes"
  helm upgrade --install "$RELEASE" "$CHART" --version "${VERSION#v}" --namespace "$NAMESPACE" --create-namespace \
    --reset-then-reuse-values --wait --timeout 5m "$@" >&2 || die "It could not be installed. Look at: kubectl get pods,events --namespace $NAMESPACE"
}

# Actions

install_binary() {
  install_program
  say "    $PROGRAM"
  case ":$PATH:" in *":$PREFIX/bin:"*) ;; *) say "    Add $PREFIX/bin to your PATH to call it by its name." ;; esac
  choose_place
  if [ -z "$SERVICE" ]; then
    SERVICE=no
    # Without somebody to ask, nothing is left running.
    if has_systemd && can_ask && confirm "Start it now, and with each session?"; then SERVICE=yes; fi
  fi
  if [ "$SERVICE" = yes ]; then
    has_systemd || die "There is no systemd for this user. The program is installed, without the service."
    set_service
  else
    say ""
    say "To start it:"
    say "  onesight \"$DIRECTORY\" --home --port $PORT"
  fi
}

install_docker() {
  choose_place
  run_container
}

# What the cluster has. Without a certificate, the ingress gives one of its own that browsers refuse.

# The default one, or the only one.
find_ingress_class() {
  kubectl get ingressclass -o jsonpath='{range .items[*]}{.metadata.name}{" "}{.metadata.annotations.ingressclass\.kubernetes\.io/is-default-class}{"\n"}{end}' 2>/dev/null |
    awk 'NF { count++; name = $1 } $2 == "true" && !found { found = $1 } END { if (found) print found; else if (count == 1) print name }'
}

# has_domain NAMESPACE SECRET: whether its certificate is for the address, also as *.example.com, and has not ended.
has_domain() {
  certificate=$(kubectl get secret --namespace "$1" "$2" -o jsonpath='{.data.tls\.crt}' 2>/dev/null | openssl base64 -d -A 2>/dev/null) || return 1
  printf '%s\n' "$certificate" | openssl x509 -noout -checkend 0 >/dev/null 2>&1 || return 1
  printf '%s\n' "$certificate" | openssl x509 -noout -text 2>/dev/null | grep -o 'DNS:[^, ]*' | grep -Fxq -e "DNS:$DOMAIN" -e "DNS:*.${DOMAIN#*.}"
}

# find_secret NAMESPACE|'': the first Secret with a certificate for the address, as NAMESPACE/NAME, there or in all of them.
find_secret() {
  if [ -n "$1" ]; then set -- --namespace "$1"; else set -- --all-namespaces; fi
  kubectl get secrets "$@" --field-selector type=kubernetes.io/tls -o jsonpath='{range .items[*]}{.metadata.namespace}{" "}{.metadata.name}{"\n"}{end}' 2>/dev/null |
    while read -r space name; do if has_domain "$space" "$name"; then echo "$space/$name"; break; fi; done
}

# The certificate that Traefik gives when there is no other, if it is for the address.
find_traefik_default() {
  for kind in tlsstores.traefik.io tlsstores.traefik.containo.us; do
    kubectl get "$kind" --all-namespaces -o jsonpath='{range .items[*]}{.metadata.namespace}{" "}{.metadata.name}{" "}{.spec.defaultCertificate.secretName}{"\n"}{end}' 2>/dev/null || true
  done |
    while read -r space store name; do if [ "$store" = default ] && [ -n "$name" ] && has_domain "$space" "$name"; then echo "$space/$name"; break; fi; done
}

# The only one, or the first that is not for tests.
find_issuer() {
  issuers=$(kubectl get clusterissuers.cert-manager.io -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' 2>/dev/null) || return 0
  case "$issuers" in *'
'*) printf '%s\n' "$issuers" | grep -iv staging | awk '/prod/ { print; found = 1; exit } !first { first = $0 } END { if (!found) print first }' ;; *) printf '%s' "$issuers" ;; esac
}

find_resolver() {
  for kind in deployments daemonsets; do
    kubectl get "$kind" --all-namespaces -o jsonpath='{range .items[*].spec.template.spec.containers[*]}{.args}{"\n"}{end}' 2>/dev/null || true
  done | tr ',' '\n' | sed -n 's/.*--certificatesresolvers\.\([A-Za-z0-9_-]*\)\..*/\1/p' | head -n 1
}

choose_certificate() {
  [ -z "$TLS" ] || return 0
  step "Looking for a certificate for $DOMAIN in the cluster"
  command -v openssl >/dev/null 2>&1 || say "    Without openssl, the ones that are there already cannot be read."
  # The one that cert-manager made for this ingress. Taken as any other Secret, nobody would renew it.
  if found=$(kubectl get secret --namespace "$NAMESPACE" onesight-tls -o jsonpath='{.metadata.annotations.cert-manager\.io/issuer-name}' 2>/dev/null) && [ -n "$found" ]; then
    kind=issuer name=$found what="The issuer $found of cert-manager gave it before."
  elif found=$(find_secret "$NAMESPACE") && [ -n "$found" ]; then
    kind=secret name=${found#*/} what="The Secret $found is for that address."
  elif found=$(find_traefik_default) && [ -n "$found" ]; then
    kind=traefik name='' what="The default certificate of Traefik, $found, is for that address."
  elif found=$(find_issuer) && [ -n "$found" ]; then
    kind=issuer name=$found what="The issuer $found of cert-manager can give it."
  elif found=$(find_resolver) && [ -n "$found" ]; then
    kind=certresolver name=$found what="The resolver $found of Traefik can give it."
  else
    kind=''
  fi
  if [ -n "$kind" ]; then
    say "    $what"
    if confirm "Use it?"; then TLS=$kind TLS_NAME=$name; return 0; fi
  else
    say "    There is none."
    found=$(find_secret '')
    if [ -n "$found" ]; then say "    The Secret $found is for that address, but an ingress only takes the ones of its namespace: copy it to $NAMESPACE to use it."; fi
  fi
  if ! can_ask; then
    say "    The ingress has no certificate. Say where it comes from with --letsencrypt or --tls-…, or --no-tls if it is before the cluster."
    TLS=none
    return 0
  fi
  say "Where does the certificate come from?"
  say "  1) Let's Encrypt, with cert-manager. The address has to lead to this cluster, and its port 80 be open"
  say "  2) A Secret of $NAMESPACE"
  say "  3) An issuer of cert-manager"
  say "  4) A resolver of Traefik"
  say "  5) Nowhere: TLS ends before the cluster"
  case "$(ask 'Choose one' 1)" in
    1) TLS=letsencrypt; return 0 ;;
    2) TLS=secret ;;
    3) TLS=issuer ;;
    4) TLS=certresolver ;;
    5) TLS=none; return 0 ;;
    *) die "Choose one of the numbers." ;;
  esac
  TLS_NAME=$(ask "Its name" "")
  is_name "$TLS_NAME" || die "\"$TLS_NAME\" is not a name for Kubernetes."
}

# An issuer that answers to Let's Encrypt through the ingress.
set_letsencrypt() {
  if ! kubectl get crd clusterissuers.cert-manager.io >/dev/null 2>&1; then
    confirm "Install cert-manager $CERT_MANAGER in the cluster, for all that it has?" || die "Nothing was installed. Say where the certificate comes from with --tls-…, or --no-tls."
    step "Installing cert-manager $CERT_MANAGER"
    helm upgrade --install cert-manager oci://quay.io/jetstack/charts/cert-manager --version "$CERT_MANAGER" --namespace cert-manager --create-namespace \
      --set crds.enabled=true --wait --timeout 5m >&2 || die "cert-manager could not be installed."
  fi
  TLS=issuer TLS_NAME=letsencrypt-prod
  ! kubectl get clusterissuer "$TLS_NAME" >/dev/null 2>&1 || return 0
  step "Creating the issuer $TLS_NAME"
  tries=0
  # Just installed, it can take a moment to accept it.
  until problem=$(kubectl apply -f - 2>&1 >/dev/null <<EOF
apiVersion: cert-manager.io/v1
kind: ClusterIssuer
metadata:
  name: $TLS_NAME
spec:
  acme:
    server: https://acme-v02.api.letsencrypt.org/directory
    privateKeySecretRef:
      name: $TLS_NAME-account
    solvers:
      - http01:
          ingress:
            ingressClassName: $INGRESS_CLASS
EOF
  ); do
    tries=$((tries + 1))
    [ "$tries" -lt 12 ] || die "The issuer could not be created: $problem"
    sleep 5
  done
}

choose_ingress() {
  if [ -z "$INGRESS_CLASS" ]; then
    INGRESS_CLASS=$(find_ingress_class)
    if [ -n "$TLS" ]; then
      [ -n "$INGRESS_CLASS" ] || die "The certificate is of the ingress. Give --ingress-class too."
    elif ! can_ask; then
      INGRESS_CLASS=''
    elif [ -n "$INGRESS_CLASS" ]; then
      confirm "Create an ingress for $DOMAIN, of the class $INGRESS_CLASS?" || INGRESS_CLASS=''
    else
      classes=$(kubectl get ingressclass --output name 2>/dev/null | sed 's/.*\///' | tr '\n' ' ')
      if [ -n "$classes" ]; then
        INGRESS_CLASS=$(ask "Create an ingress of which class? There are: ${classes% }. Empty for none" "")
        case "$INGRESS_CLASS" in *[!a-z0-9.-]*) die "\"$INGRESS_CLASS\" is not a name for Kubernetes." ;; esac
      fi
    fi
  fi
  [ -n "$INGRESS_CLASS" ] || return 0
  choose_certificate
  if [ "$TLS" = letsencrypt ]; then set_letsencrypt; fi
}

install_helm() {
  say "The cluster is $(kubectl config current-context), and the namespace $NAMESPACE."
  confirm "Install it there?" || exit 0
  # Again with nothing new, it keeps what it had.
  if [ -z "$DOMAIN" ] && [ -z "$NOW" ]; then
    DOMAIN=$(ask "What will its address be? As design.example.com" "" | tr '[:upper:]' '[:lower:]')
    DOMAIN=${DOMAIN#https://} DOMAIN=${DOMAIN%/}
    case "$DOMAIN" in ''|*[!a-z0-9.-]*) die "It needs an address: --domain design.example.com" ;; esac
  fi
  if [ -n "$DOMAIN" ]; then choose_ingress; fi
  set --
  if [ -n "$DOMAIN" ]; then set -- "$@" --set "domain=$DOMAIN"; fi
  if [ -n "$INGRESS_CLASS" ]; then set -- "$@" --set ingress.enabled=true --set "ingress.className=$INGRESS_CLASS"; fi
  if [ -n "$NOW" ] && [ -n "$TLS" ]; then
    # What the certificate of before needed. If it stayed, cert-manager would write over a Secret of somebody.
    set -- "$@" --set ingress.tlsSecret=
    values=$(helm get values "$RELEASE" --namespace "$NAMESPACE" 2>/dev/null) || values=''
    for name in cert-manager.io/cluster-issuer traefik.ingress.kubernetes.io/router.entrypoints traefik.ingress.kubernetes.io/router.tls traefik.ingress.kubernetes.io/router.tls.certresolver; do
      case "$values" in *"$name:"*) set -- "$@" --set "ingress.annotations.$(printf '%s' "$name" | sed 's/\./\\./g')=null" ;; esac
    done
  fi
  case "$TLS" in
    secret) set -- "$@" --set "ingress.tlsSecret=$TLS_NAME" ;;
    issuer) set -- "$@" --set-string "ingress.annotations.cert-manager\\.io/cluster-issuer=$TLS_NAME" --set ingress.tlsSecret=onesight-tls ;;
    traefik|certresolver)
      router='ingress.annotations.traefik\.ingress\.kubernetes\.io/router'
      set -- "$@" --set-string "$router\\.entrypoints=websecure" --set-string "$router\\.tls=true"
      if [ "$TLS" = certresolver ]; then set -- "$@" --set-string "$router\\.tls\\.certresolver=$TLS_NAME"; fi ;;
  esac
  apply_chart "$@"
  # The address, and the code of the first time.
  kubectl logs --namespace "$NAMESPACE" "deploy/$RELEASE" >&2 || say "It is installed. The code of the first time is in its logs, which could not be read now."
  if [ "$TLS" = issuer ]; then say "The certificate can take a minute. To see it: kubectl get certificate --namespace $NAMESPACE"; fi
}

update_binary() {
  install_program
  if [ -f "$UNIT" ] && has_systemd; then systemctl --user try-restart onesight; fi
}

update_docker() {
  DIRECTORY=$(in_container '{{range .Mounts}}{{if eq .Destination "/designs"}}{{.Source}}{{end}}{{end}}')
  if [ -z "$PORT" ]; then PORT=$(in_container '{{range $port, $_ := .HostConfig.PortBindings}}{{$port}}{{end}}'); PORT=${PORT%%/*}; fi
  if [ -z "$DIRECTORY" ] || [ -z "$PORT" ]; then die "The container is not one of this script. Use reinstall."; fi
  run_container
}

update_helm() { apply_chart; }

uninstall_binary() {
  if [ -f "$UNIT" ]; then
    if has_systemd; then systemctl --user disable --quiet --now onesight || true; fi
    rm -f "$UNIT"
    if has_systemd; then systemctl --user daemon-reload; fi
  fi
  rm -f "$PROGRAM"
}

uninstall_docker() {
  image=$(in_container '{{.Config.Image}}')
  docker rm -f "$CONTAINER" >/dev/null
  docker rmi "$image" >/dev/null 2>&1 || true
}

uninstall_helm() {
  helm uninstall "$RELEASE" --namespace "$NAMESPACE" --wait >&2 || die "It could not be uninstalled."
}

command -v curl >/dev/null 2>&1 || die "It needs curl."
[ "$METHOD" != docker ] || has_docker || die "Docker is not running, or this user cannot use it."
[ "$METHOD" != helm ] || has_cluster || die "It needs helm and kubectl, and a cluster that answers."

# With several, --method says which.
NOW=''
for method in ${METHOD:-binary docker helm}; do
  if NOW=$(installed "$method"); then METHOD=$method; break; fi
  NOW=''
done

if [ -z "$ACTION" ]; then
  can_ask || die "Say what to do: install, reinstall, update or uninstall."
  if [ -z "$NOW" ]; then ACTION=install; else
    say "1sight $NOW is installed ($METHOD)."
    say "  1) Update"
    say "  2) Reinstall"
    say "  3) Uninstall"
    say "  4) Nothing"
    case "$(ask 'What do you want to do?' 1)" in 1) ACTION=update ;; 2) ACTION=reinstall ;; 3) ACTION=uninstall ;; *) exit ;; esac
  fi
fi

if [ -z "$NOW" ]; then
  case "$ACTION" in update|uninstall) die "1sight is not installed." ;; esac
elif [ "$ACTION" = install ]; then
  die "1sight $NOW is installed already ($METHOD). Use update or reinstall."
fi

if [ -z "$METHOD" ]; then
  METHOD=binary
  if can_ask && { has_docker || has_cluster; }; then
    say "How do you want to install it?"
    say "  1) As a program. Screenshots and the accessibility check need Chrome or Chromium"
    # Only what there is, one after another.
    set -- binary
    if has_docker; then set -- "$@" docker; say "  $#) In Docker, with everything"; fi
    if has_cluster; then set -- "$@" helm; say "  $#) In Kubernetes, for several people with accounts"; fi
    case "$(ask 'Choose one' 1)" in 1) ;; 2) METHOD=${2:-} ;; 3) METHOD=${3:-} ;; *) METHOD='' ;; esac
    [ -n "$METHOD" ] || die "Choose one of the numbers."
  fi
fi

case "$ACTION" in
  uninstall)
    confirm "Uninstall 1sight $NOW? Your designs stay" || exit 0
    "uninstall_$METHOD"
    say "1sight is uninstalled. Your designs are where they were." ;;
  update)
    find_version
    if [ "$NOW" = "$VERSION" ]; then say "1sight $NOW is the one that you have."; exit; fi
    "update_$METHOD"
    say "1sight is now $VERSION. It was $NOW." ;;
  *)
    find_version
    "install_$METHOD" ;;
esac
