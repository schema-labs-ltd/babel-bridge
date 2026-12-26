# Publishing What’s new

Edit the dated HTML section for the release. For a new day, copy a short section
into a new `YYYY-MM-DD.html` file. Use the first day of the release for the
filename and the `time` element’s `datetime`. Give the date heading a unique
ID and match it in the section’s `aria-labelledby`.

Give each article a permanent ID and link its heading to that ID. Keep previous
links intact. Use a visible platform label and one or more space-separated
`data-platform` values from `web`, `apple`, `server` and `integrations`.
Mark unreleased Apple changes **In testing** and mention server requirements.

Run `npx nx build website`, then `npx nx run website:verify`. Commit the source
and the generated `docs/whats-new.html` together. The build inserts the sections
newest first in `page.html.in`. The complete page works on static hosting and
with JavaScript disabled.
