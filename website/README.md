# Skimroom website

The static website for Skimroom. It is separate from the npm package: the package's `files` list leaves
this folder out, and the site has no dependencies of its own.

```bash
cd website
npm run check                 # builds twice (production and preview) and checks every page
npm run build                 # writes dist/
npm run preview               # http://127.0.0.1:4173, with the production security headers
node check.mjs --live <url>   # checks a deployed site, including links to other sites
```

## Where things are

| Path              | Contents                                                                    |
| ----------------- | --------------------------------------------------------------------------- |
| `content/`        | One HTML file per page. The comment at the top holds its title and summary. |
| `site.config.mjs` | The page list, links, and the current release                               |
| `lib/`            | The page template and a small Markdown renderer for the changelog           |
| `static/`         | Styles, font, images, and the copy-button script                            |
| `vercel.json`     | Build settings, clean addresses, and security headers                       |

## When a version is released

1. Copy `CHANGELOG.md` to `content/changelog.md`. The check fails while they differ.
2. In `site.config.mjs`, update `release` and set `onNpm` to `true` once the version is on npm. That
   removes the "not on npm yet" notices.
3. If `docs/benchmarks.md` changed, update `content/benchmark-results.json`.

## Hosting

The site is built for Vercel, with `website` as the project's root directory. The build works out its
own address:

- `SITE_URL`, if set, always wins.
- Otherwise it uses `VERCEL_PROJECT_PRODUCTION_URL`, which Vercel sets to your custom domain once one
  is attached. **A new domain needs a redeploy, not a code change.**
- Only production deployments may be indexed. Previews get `noindex`.

`search-console.md` explains how to attach a domain and get the site into Google.

## Design

Two colours carry meaning on every page: marigold is what is sent, periwinkle is what is kept. The torn
ticket on the start page shows the idea: two halves with the same code. The log in it is real output;
`content/sample-*.txt` hold both versions. `PRODUCT.md` lists the facts the text has to respect.

The font is Figtree, under the SIL Open Font License (`static/fonts/figtree-license.txt`).
