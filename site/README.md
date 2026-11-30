# postlite.tech

The marketing site at https://postlite.tech: static HTML and CSS, no build step.

- `index.html`: homepage
- `agents/index.html`: video agents page
- `assets/`: shared stylesheet (`site.css`), fonts, screenshots and the sample agent video

Deploy (Cloudflare Workers static assets, custom domains in `wrangler.jsonc`):

```sh
cd site && npx wrangler deploy
```
