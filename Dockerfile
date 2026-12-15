# HangulParse v2.0 Standalone Container (Native Node 22 HWPX/HWP5-ViewText/DOCX/XLSX + Poppler PDF + LibreOffice H2Orestart Fallback)
# Clean OSS Licenses Only: MIT (HangulParse) + MPL-2.0 (LibreOffice & H2Orestart) + GPL (poppler-utils CLI) + SIL OFL 1.1 (Nanum Fonts)
FROM node:22-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    APIFY_CONTAINER_PORT=8787 \
    PORT=8787

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      poppler-utils \
      libreoffice-writer-nogui \
      fonts-nanum \
      fonts-nanum-coding \
    && rm -rf /var/lib/apt/lists/*

# Optional H2Orestart v0.8.0 (MPL-2.0) LibreOffice extension for legacy HWP 3.0 / complex HWP fallback
RUN mkdir -p /opt/h2orestart \
    && curl -fsSL "https://github.com/ebandal/H2Orestart/releases/download/v0.8.0/H2Orestart-0.8.0.oxt" -o /opt/h2orestart/H2Orestart-0.8.0.oxt \
    && unopkg add --shared /opt/h2orestart/H2Orestart-0.8.0.oxt || true

WORKDIR /usr/src/app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY .actor ./.actor
COPY src ./src
COPY benchmarks ./benchmarks
COPY README.md LICENSE THIRD_PARTY_NOTICES.md ./

EXPOSE 8787

CMD ["node", "src/actor-main.mjs"]
