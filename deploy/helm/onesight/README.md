# Chart of 1sight

1sight for several people, with accounts, in Kubernetes: one pod, a volume with the designs and the accounts, and an ingress if you want it.
The image has Chromium, for the screenshots and the accessibility check.

## Install

```sh
helm install onesight oci://ghcr.io/jgermade/charts/onesight --namespace onesight --create-namespace \
  --set domain=design.example.com \
  --set ingress.enabled=true --set ingress.className=nginx --set ingress.tlsSecret=design-example-com-tls
```

`setup.sh install --method helm` finds the class of ingress and the certificate that the cluster has, and asks only to confirm
them. If there is no certificate, it can install cert-manager with Let's Encrypt. Then, the code to make the first account, which lasts an hour:

```sh
kubectl logs -n onesight deploy/onesight
```

Deleting the pod gives another one. There, 1sight also asks for a mail server, which sends the codes to enter.

## What to know

- **The address** has to be HTTPS, and `domain` is the only one that it answers to. TLS is of the ingress or of what is before the cluster.
  Without the ingress of the chart, send the requests to the service with the same `Host`.
- **With cert-manager**, set `ingress.annotations."cert-manager\.io/cluster-issuer"` and any name in `ingress.tlsSecret`.
- **With the ingress of nginx**, set `nginx.ingress.kubernetes.io/proxy-body-size: 32m`, or it refuses the images of more than 1 MB.
- **There is one pod**, and an update stops it for some seconds: two would write in the same files.
- **Uninstalling keeps the volume.** Installing again with the same name and namespace finds it. To delete the designs too:
  `kubectl delete pvc -n onesight onesight`.
- **Your designs** go in with a volume of yours (`persistence.existingClaim`), or with a copy:
  `tar c -C ~/designs . | kubectl exec -i -n onesight deploy/onesight -- tar x -C /designs`.
- **Copies of the volume** are yours to make: it has the designs, and the accounts with the password of the mail server.
- It runs without root, without writing outside its volume and `/tmp`, and without access to the cluster, unless you turn on `selfUpdate`.

## Updates

*Settings* tells the administrators that there is a new version, and the command to install it. For that it asks GitHub at most twice a day, only when one of them looks.
`updateCheck: false` turns it off.

With `selfUpdate.enabled`, they can install it from there, after confirming with a passkey or a code by mail:

```sh
helm upgrade onesight oci://ghcr.io/jgermade/charts/onesight -n onesight --reset-then-reuse-values --set selfUpdate.enabled=true
```

- **Who does what.** The server can only write the version that it wants in one ConfigMap. The updater, another pod with its own account, starts a Job, which installs the chart
  only if it is newer and the workflow of releases of 1sight signed it. It installs that one by its digest.
- **Give 1sight a namespace of its own.** The updater can write everything that the chart has there, and Helm keeps its releases in Secrets, so it can read and write all the Secrets
  of the namespace.
- **If the new version does not start** in five minutes, Helm goes back to the one of before. If it had changed the accounts, they go back too, as they were when the update was asked
  for. The designs do not: make a copy of the volume if they matter.
- **It needs** a volume (`persistence.enabled`) and the image of the chart: with an `image.tag` or an `image.digest` of yours, it does not update.
- **It is not for** an install of Argo CD or Flux, which would undo it. A version that changes what the updater can do has to be installed by hand.
- **Behind a proxy**, set `HTTPS_PROXY` in `selfUpdate.env`, and also `NO_PROXY` with the address of the API of the cluster, as `10.43.0.1,.svc`.

If nobody can confirm, for a lost passkey or a mail server that does not work, this lets the administrators go on for ten minutes without it:

```sh
kubectl exec -n onesight deploy/onesight -- onesight /designs --no-confirm
```

Each release signs the chart, and it runs the image of that release by its digest:

```sh
cosign verify ghcr.io/jgermade/charts/onesight@sha256:<digest of CHART.txt> \
  --certificate-identity-regexp '^https://github\.com/jgermade/(onesight|1sight)/\.github/workflows/release\.yml@refs/(heads/main|tags/v.*)$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

[`values.yaml`](values.yaml) has every value, with what it is for.
