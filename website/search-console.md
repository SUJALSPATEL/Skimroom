# Getting the site into Google

A sitemap only tells Google that pages exist. Google decides whether and when to index them, and no
setting guarantees a position. The site counts as indexed when Search Console says so.

Replace `example.dev` with your domain.

## 1. Attach the domain in Vercel

1. In the Vercel project, open **Settings → Domains** and add `example.dev` and `www.example.dev`.
   Let `www` redirect to `example.dev`.
2. Add the DNS records Vercel shows at your domain provider, and wait until both say **Valid**.
3. Redeploy production. The build picks up the domain by itself.
4. Set the `*.vercel.app` address to redirect to `example.dev`, so only one copy of the site exists.
5. Run `node check.mjs --live https://example.dev`. Each page should show status 200, a canonical
   address on your domain, and `index, follow`.

## 2. Verify the domain in Search Console

1. Open <https://search.google.com/search-console> and add a property of type **Domain**. Enter
   `example.dev` without `https://`. This covers `www` and every address below it.
2. Copy the TXT record Google shows (`google-site-verification=…`).
3. Add it at your DNS provider: type `TXT`, name `@`, and the copied value. Keep the other records.
4. Click **Verify**. DNS can take from minutes to a day. Leave the record in place afterwards.

`npmjs.com` and `github.com` are not yours, so they can't be added. Google finds those pages itself.

## 3. Submit the sitemap

Under **Sitemaps**, enter `https://example.dev/sitemap.xml`. The status should become **Success** with
9 discovered pages.

## 4. Request indexing

Paste each address into **URL Inspection**, choose **Test live URL**, then **Request indexing**. There
is a daily limit, so go in this order:

1. `https://example.dev/`
2. `https://example.dev/installation`
3. `https://example.dev/integrations`
4. `https://example.dev/docs`
5. `https://example.dev/architecture`
6. `https://example.dev/benchmarks`
7. `https://example.dev/faq`
8. `https://example.dev/changelog`
9. `https://example.dev/privacy`

For each page, the live test should show:

- **Page can be indexed**, with crawling and indexing both allowed
- the page's own address as **User-declared canonical**
- a screenshot with styles and the full text

After indexing, **Google-selected canonical** should be the same address.

## 5. Watch the reports

Check **Page indexing** once a week for the first month.

| Status                                | Meaning and next step                                                  |
| ------------------------------------- | ---------------------------------------------------------------------- |
| Discovered, currently not indexed     | Google knows the page but hasn't visited. Wait.                        |
| Crawled, currently not indexed        | Google visited and passed. Links from other sites and time help most.  |
| Excluded by 'noindex' tag             | Wrong for these nine pages. Check that this is a production deployment |
| Duplicate, Google chose other address | Check the redirects from `www` and `*.vercel.app`.                     |

**Performance** shows which searches lead here. For a new name, expect "skimroom" first; general phrases
take longer and may not come.
