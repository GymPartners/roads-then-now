# Processing tools: osmium-tool, Python (pyosmium, shapely) and Geofabrik's OAuth cookie client.
FROM debian:trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      osmium-tool python3 python3-pyosmium python3-shapely python3-requests \
      curl ca-certificates jq time \
 && rm -rf /var/lib/apt/lists/*

# Pinned commit of https://github.com/geofabrik/sendfile_osm_oauth_protector
ARG GEOFABRIK_OAUTH_COMMIT=229dca37a41b406235cebbf7efccaf473b4d7061
RUN curl -fsSL -o /usr/local/bin/oauth_cookie_client.py \
      https://raw.githubusercontent.com/geofabrik/sendfile_osm_oauth_protector/${GEOFABRIK_OAUTH_COMMIT}/oauth_cookie_client.py \
 && chmod +x /usr/local/bin/oauth_cookie_client.py

WORKDIR /work
