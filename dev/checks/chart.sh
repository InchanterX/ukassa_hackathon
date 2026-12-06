#!/bin/sh
set -eu
chart=/workspace/charts/ukassa
helm lint --strict "$chart"
helm template ukassa "$chart" > /tmp/base.yaml
cmp /tmp/base.yaml /workspace/deploy/base/resources.yaml
helm template ukassa "$chart" --namespace ukassa-demo -f "$chart/demo-values.yaml" > /tmp/demo.yaml
cmp /tmp/demo.yaml /workspace/deploy/overlays/demo/resources.yaml
for setting in store.mode=manual widget.embedding.mode=iframe payment.profile=live; do
  if helm template ukassa "$chart" --set "$setting" >/tmp/invalid.yaml 2>/tmp/invalid.log; then
    echo "Unsupported setting accepted: $setting" >&2
    exit 1
  fi
  grep -q 'must be one of' /tmp/invalid.log
  grep -q "${setting%%=*}" /tmp/invalid.log
 done
for postgres in true false; do
  for redis in true false; do
    helm template ukassa "$chart" --set "postgres.internal=$postgres,redis.internal=$redis,postgres.host=db.external.test,redis.host=cache.external.test" > /tmp/external.yaml
    if [ "$postgres" = false ]; then
      ! grep -q 'kind: StatefulSet' /tmp/external.yaml
      ! grep -q 'volumeClaimTemplates:' /tmp/external.yaml
    else
      grep -q 'kind: StatefulSet' /tmp/external.yaml
    fi
    if [ "$redis" = false ]; then
      ! grep -q 'name: ukassa-redis' /tmp/external.yaml
    else
      grep -q 'name: ukassa-redis' /tmp/external.yaml
    fi
    grep -q 'value: "db.external.test"' /tmp/external.yaml
    grep -q 'value: "cache.external.test"' /tmp/external.yaml
  done
done
helm template ukassa "$chart" \
  --set-string image=ukassa-app:source-render-check \
  --set-string store.secret=alternate-store,model.secret=alternate-model,payment.secret=alternate-payment,operatorSecret=alternate-operator \
  --set ports.app=9090,ports.service=90,ports.postgres=5433,ports.redis=6380,probes.readiness.periodSeconds=7,retention.sessionSeconds=3600 > /tmp/override.yaml
for expected in 'image: "ukassa-app:source-render-check"' 'name: alternate-store' 'name: alternate-model' 'name: alternate-payment' 'name: alternate-operator' 'containerPort: 9090' 'port: 90, targetPort: 9090' 'SESSION_TTL_SECONDS: "3600"' 'periodSeconds: 7'; do
  grep -Fq "$expected" /tmp/override.yaml
done
if grep -Eq '^kind: Secret$|^stringData:|^data:.*password' /tmp/base.yaml /tmp/demo.yaml; then
  echo 'Unexpected credential-bearing artifact' >&2
  exit 1
fi
echo 'Chart lint, modes, dependency combinations, overrides and generated drift pass'
