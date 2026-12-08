# Third-Party Notices

HangulParse core (`src/*.mjs`) has zero external runtime dependencies and is licensed under the MIT License.

When packaged as a container image (`Dockerfile`) for Apify Store or self-hosted fallback conversion, the container optionally bundles the following open-source components under their respective licenses:

1. **LibreOffice** — Mozilla Public License 2.0 (MPL-2.0) — https://www.libreoffice.org/about-us/licenses/
2. **H2Orestart (v0.8.0)** — Mozilla Public License 2.0 (MPL-2.0) — https://github.com/ebandal/H2Orestart
3. **Nanum Fonts (`fonts-nanum`)** — SIL Open Font License 1.1 (OFL-1.1)
4. **Apify SDK (`apify`, optional dependency)** — Apache License 2.0 — https://github.com/apify/apify-sdk-js

All components are invoked cleanly as standalone binaries/libraries in compliance with their respective licenses.
