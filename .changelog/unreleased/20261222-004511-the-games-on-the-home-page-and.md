---
type: fixed
breaking: false
audience: user
commits: 
---
The games on the home page and in Getting started work in two tabs of one browser, as the text says to try them. The page made both tabs the same guest, so the second tab took the seat of the first; it now keeps a guest per tab, with `new AccountClient({ storage: sessionStorage })`. If you copied one of them, make the same change. See [Getting started](https://tickflare.gridpaper.dev/guide/getting-started).
