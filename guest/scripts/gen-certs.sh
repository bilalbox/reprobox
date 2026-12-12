#!/bin/sh
set -eu

CERT_DIR="${1:-/opt/lab/certs}"
mkdir -p "$CERT_DIR"
cd "$CERT_DIR"

# 1. Trusted Lab CA
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout ca.key -out ca.crt \
  -subj "/CN=NetJvmLab-CA"

# 2. Valid Server Cert signed by Lab CA
openssl req -newkey rsa:2048 -nodes \
  -keyout server.key -out server.csr \
  -subj "/CN=lab.local"
cat > server.ext <<EOF
subjectAltName=DNS:lab.local,DNS:localhost,IP:127.0.0.1,IP:10.0.0.2
extendedKeyUsage=serverAuth
EOF
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -out server.crt -days 365 -extfile server.ext
openssl pkcs12 -export -in server.crt -inkey server.key -certfile ca.crt \
  -out server.p12 -passout pass:changeit

# 3. Untrusted CA + Server Cert
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
  -keyout untrusted-ca.key -out untrusted-ca.crt \
  -subj "/CN=Rogue-CA"
openssl req -newkey rsa:2048 -nodes \
  -keyout server-untrusted.key -out server-untrusted.csr \
  -subj "/CN=lab.local"
openssl x509 -req -in server-untrusted.csr -CA untrusted-ca.crt -CAkey untrusted-ca.key -CAcreateserial \
  -out server-untrusted.crt -days 365 -extfile server.ext
openssl pkcs12 -export -in server-untrusted.crt -inkey server-untrusted.key -certfile untrusted-ca.crt \
  -out server-untrusted.p12 -passout pass:changeit

# 4. Expired Server Cert (1 day validity? Wait: -days 0 or faketime, or use openssl ca/x509 -days -1 if supported; let's check!)
# OpenSSL 3 x509 -days 0 creates a cert valid for 0 seconds (immediately expired!)
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -out server-expired.crt -days 0 -extfile server.ext
openssl pkcs12 -export -in server-expired.crt -inkey server.key -certfile ca.crt \
  -out server-expired.p12 -passout pass:changeit

# 5. Client Cert for mTLS
openssl req -newkey rsa:2048 -nodes \
  -keyout client.key -out client.csr \
  -subj "/CN=lab-client"
openssl x509 -req -in client.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
  -out client.crt -days 365
openssl pkcs12 -export -in client.crt -inkey client.key -certfile ca.crt \
  -out client.p12 -passout pass:changeit

# 6. Truststore with Trusted Lab CA
keytool -importcert -noprompt -alias lab-ca -file ca.crt \
  -keystore truststore.p12 -storetype PKCS12 -storepass changeit

rm -f *.csr *.ext *.srl
