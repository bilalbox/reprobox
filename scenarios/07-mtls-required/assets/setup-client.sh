#!/bin/sh
set -eu

if ! grep -q "mtls.lab.local" /etc/hosts 2>/dev/null; then
  printf "10.0.1.2 mtls.lab.local\n" >> /etc/hosts
fi

mkdir -p /etc/client-certs

# Untrusted client cert signed by Rogue-CA
openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout /etc/client-certs/dev-client.key \
  -out /tmp/dev-client.csr \
  -subj "/CN=dev-client" 2>/dev/null

cat > /tmp/dev-client.ext <<'EOF'
extendedKeyUsage=clientAuth
EOF

openssl x509 -req -in /tmp/dev-client.csr \
  -CA /opt/lab/certs/untrusted-ca.crt -CAkey /opt/lab/certs/untrusted-ca.key -CAcreateserial \
  -out /etc/client-certs/dev-client.crt -days 365 -extfile /tmp/dev-client.ext 2>/dev/null

# Trusted client cert signed by Lab Root CA (pre-baked)
cp /opt/lab/certs/client.crt /etc/client-certs/service-client.crt
cp /opt/lab/certs/client.key /etc/client-certs/service-client.key

rm -f /tmp/dev-client.csr /tmp/dev-client.ext /opt/lab/certs/*.srl
rm -f "$0"
