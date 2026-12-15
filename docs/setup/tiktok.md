# TikTok

postlite publishes to TikTok through **your own TikTok developer app** with Login Kit (OAuth 2.0) and the
Content Posting API. It supports:

- **Videos**: Direct Post to the profile. postlite uploads the file to TikTok in chunks, so videos need no domain verification.
- **Photo posts**: 1–35 JPEG or WebP photos with a title and a description. TikTok downloads them from your `PUBLIC_URL`, so that domain must be verified in the TikTok app.
- **Drafts**: "Send to TikTok inbox" puts a video or photos in the creator's TikTok inbox, where they finish and post it in the app.
- **Analytics**: follower count and the views, likes, comments and shares of recent public videos.

*Checked against the official TikTok for Developers docs on 2026-12-15.*

## Before you start: what TikTok allows

- **Until TikTok audits your app, every post is private.** An unaudited app can only post with "Who can view" set to
  **Only me**, the TikTok account must be **private** while posting, and at most **5 creators a day** can post through it.
  postlite shows TikTok's message if you try anything else.
- **To post publicly**, request the [Content Posting API audit](https://developers.tiktok.com/application/content-posting-api).
  TikTok reviews how the app is used. Its guidelines say Direct Post is not meant for internal tools that only post
  to accounts your own team manages, so an audit for a purely personal setup may be refused.
  Until then, **Send to TikTok inbox** is the practical way to get finished posts onto a public profile: postlite
  uploads the video or photos, and you tap Post in the TikTok app.
- Each creator can post about **15 times a day** in total, across all apps.
- Access tokens last a short time (TikTok's docs say 2 hours) and **refresh tokens rotate**. postlite refreshes them
  by itself. If an account is not used for about 6 months, the refresh token expires and you reconnect.

## 1. Create the app

1. Sign in at [developers.tiktok.com](https://developers.tiktok.com) and open **Manage apps → Connect an app**.
   Choose yourself or an organization as the owner.
2. Fill in the app details:
   - **Icon** (1024×1024), **name**, **category** and **description**. The description is shown on TikTok's consent screen.
   - **Terms of Service URL** and **Privacy Policy URL**. TikTok verifies these for new apps.
   - **Platform: Web**, with your `PUBLIC_URL` (for example `https://YOUR-DOMAIN`) as the website URL.

## 2. Add the products and scopes

1. **Add products:** **Login Kit** and **Content Posting API**.
2. In the Content Posting API settings, turn on **Direct Post**.
3. **Scopes:** add all of these.

   | Scope | What postlite uses it for |
   | --- | --- |
   | `user.info.basic` | Your TikTok name and avatar |
   | `user.info.profile` | Your @username, for post links |
   | `user.info.stats` | Follower, like and video counts (analytics) |
   | `video.publish` | Post videos and photos to the profile (Direct Post) |
   | `video.upload` | Send drafts to the TikTok inbox |
   | `video.list` | Read your public videos and their stats (analytics) |

   `user.info.basic` and `video.publish` are required. Without the others, postlite still posts, but drafts or analytics are unavailable.
4. **Login Kit → Redirect URI (Web):** paste the redirect URI from postlite's **Settings → Platform apps → TikTok** card.
   It looks like `https://YOUR-DOMAIN/oauth/tiktok/callback`. It must be HTTPS and match exactly.

## 3. Photo posts: verify your domain

TikTok only accepts photos by downloading them from a URL it trusts. postlite serves media at
`https://YOUR-DOMAIN/m/…`, so verify that domain:

1. In the TikTok app → **URL properties** → **Add URL property → Domain**, enter the host of `PUBLIC_URL`
   (for example `postlite.example.com`).
2. TikTok shows a **TXT record**. Add it to your DNS (on Cloudflare: DNS → Records → Add record → TXT) and press **Verify**.

Videos don't need this: postlite uploads the file itself (`FILE_UPLOAD`).
The media URLs must be public HTTPS and must not redirect.

## 4. Paste the credentials into postlite

1. Copy the **Client key** and **Client secret** from the app page.
2. In postlite: **Settings → Platform apps → TikTok** → paste both → **Save** → **Test**.
   Test asks TikTok for a client token (`client_credentials`), which proves the key and secret match.
   Or set `TIKTOK_CLIENT_KEY` and `TIKTOK_CLIENT_SECRET` in `.env`.
3. **Accounts → TikTok → Connect**, log in to TikTok and approve every permission.

### Trying it before the review: Sandbox

The app page has a **Sandbox** mode with its own client key and secret. Add your TikTok account as a
**target user** there, paste the sandbox key and secret into postlite, and connect. Sandbox has the same
private-only rules as an unaudited app.

## 5. Posting

In the composer, the TikTok tab follows TikTok's posting rules:

- It loads the account's **creator info** each time you open the composer. That shows your TikTok nickname, the
  **Who can view** options TikTok offers right now, which interactions you turned off in TikTok, and the longest
  video this account may post (3 minutes for everyone, 5 or 10 minutes for some accounts).
- **Who can view** has no default. You pick it for every post.
- **Comment / Duet / Stitch** start off. Turn on the ones you want. Photo posts only have Comment.
- **Disclose post content**: tick **Your brand** (labeled "Promotional content") and/or **Branded content**
  (labeled "Paid partnership"). Branded content can't be **Only me**.
- For **photo posts**, the caption becomes the description (up to 4,000 characters on TikTok; postlite keeps all
  TikTok captions to 2,200), and there is a separate **Title** of up to 90 characters.
- After publishing, a post can take a few minutes to show on the profile. Private (**Only me**) posts and inbox
  drafts have no public link, so postlite links to the profile.

| Rule | Limit |
| --- | --- |
| Video | One MP4, MOV or WebM file, up to 4 GB, 360–4096 px wide and high, 23–60 FPS |
| Video length | 3 minutes for every account; up to 10 minutes where TikTok allows it |
| Photos | 1–35 JPEG or WebP photos, up to 20 MB each, up to 1080p |
| Caption | 2,200 characters (video); photo title 90 |

For agents: call `get_tiktok_creator_info` before `create_post`, then set `settings.privacy_level` to one of the
returned `privacy_level_options`. See `list_platforms` for the full settings schema.

## Troubleshooting

| Message | What to do |
| --- | --- |
| *not audited yet, so it can only post as "Only me" to a private account* | Set **Who can view** to Only me and make the TikTok account private (TikTok app → Settings → Privacy), use **Send to TikTok inbox**, or request the audit. |
| *daily limit of creators who can post* | Unaudited apps allow 5 creators a day. Try tomorrow. |
| *only downloads photos from a verified domain* | Verify the domain of `PUBLIC_URL` under URL properties (step 3). |
| *TikTok did not grant: video.publish* | Add the Content Posting API with Direct Post and the scopes in step 2, then connect again. |
| *daily posting limit* | The creator has posted about 15 times today across all apps. Try tomorrow. |
| *Sending drafts needs TikTok app version 31.8 or newer* | Update the TikTok app on the phone. |
| *Too many TikTok drafts are waiting* | At most 5 drafts a day can wait in the inbox. Post or delete them in TikTok. |
| *refresh token is invalid or expired* | Reconnect the account from **Accounts**. |
