# Website fonts

The public site ships the Latin WOFF2 files below under the SIL Open Font
License 1.1. Each file is unchanged from its Fontsource npm package. The
licences include each family's copyright notices.

| Family | npm package | Licence |
| --- | --- | --- |
| IBM Plex Mono | `@fontsource/ibm-plex-mono@5.3.2` | [ibm-plex-mono-OFL.txt](ibm-plex-mono-OFL.txt) |
| IBM Plex Sans | `@fontsource-variable/ibm-plex-sans@5.3.1` | [ibm-plex-sans-OFL.txt](ibm-plex-sans-OFL.txt) |
| Space Grotesk | `@fontsource-variable/space-grotesk@5.3.1` | [space-grotesk-OFL.txt](space-grotesk-OFL.txt) |

To refresh a family, use `npm pack --ignore-scripts` with the exact package
and version, verify the archive against `npm view <package> dist.integrity`,
and copy the named files from `package/files/` along with `package/LICENSE`.
Update `SHA256SUMS` and run `npx nx run website:verify` from the repository root.
