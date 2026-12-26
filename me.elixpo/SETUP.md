# Set up me.elixpo and add your portfolio

Anyone can add a portfolio page to [me.elixpo.com](https://me.elixpo.com). This
guide gets you from zero to an open pull request on Windows, macOS or Linux,
or with nothing installed at all. Short version: [CONTRIBUTING.md](CONTRIBUTING.md#add-your-portfolio).

You need a GitHub account. No Elixpo keys, accounts or secrets are needed.

## Option 1: in the browser (nothing to install)

Good if you only want to add your page and don't need a local preview.

1. Open <https://github.com/elixpo/me.elixpo> and click **Fork**.
2. On your fork, press <kbd>.</kbd> (full stop). The code opens in VS Code in your browser (github.dev).
3. Follow [Add your page](#add-your-page) below. To upload photos, drag them from your computer into the folder in the file tree.
4. In the **Source Control** panel (left), write a message such as `feat: add yourname's portfolio` and click **Commit & Push**.
5. Back on your fork on github.com, click **Contribute → Open pull request**.

## Option 2: on your computer (with a live preview)

### 1. Install Git and Node.js 20 or newer

**Windows**
- Git: <https://git-scm.com/download/win> (keep the defaults).
- Node.js: the **LTS** installer from <https://nodejs.org>.
- Or, in PowerShell: `winget install Git.Git OpenJS.NodeJS.LTS`

**macOS**
- With Homebrew: `brew install git node`
- Or the **LTS** installer from <https://nodejs.org> (Git comes with `xcode-select --install`).

**Linux (Ubuntu/Debian)**
```bash
sudo apt update && sudo apt install -y git curl
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
source ~/.bashrc
nvm install --lts
```

Check both, in a new terminal:
```bash
git --version
node -v   # must be v20 or newer
```

### 2. Fork, clone and run

1. Fork <https://github.com/elixpo/me.elixpo> on GitHub.
2. Clone your fork and start the site:
```bash
git clone https://github.com/<your-username>/me.elixpo.git
cd me.elixpo
npm install
npm run dev
```
3. Open <http://localhost:3000>. Leave this terminal running; the page reloads when you save a file.

## Add your page

Pick a **slug**: your page address, lowercase letters only (`me.elixpo.com/yourname`).

1. **Copy an example.** Duplicate `content/souvik` as `content/yourname`, and `public/assets/souvik` as `public/assets/yourname`.
   On macOS/Linux/WSL:
   ```bash
   cp -r content/souvik content/yourname
   cp -r public/assets/souvik public/assets/yourname
   ```
   On Windows PowerShell:
   ```powershell
   Copy-Item -Recurse content\souvik content\yourname
   Copy-Item -Recurse public\assets\souvik public\assets\yourname
   ```
2. **Write your details.** Replace every value in `content/yourname/*.json` with your own, and change every `/assets/souvik/` path to `/assets/yourname/`. Only `profile.json` is required; delete the files you don't need and that page shows "Coming soon". The pages in your menu come from `menuItems` in `profile.json`; remove the ones you don't want.
3. **Add your photos.** Replace the images in `public/assets/yourname/` with your own, keeping the same file names. The directory card is `about/landing-card.webp` (a square portrait). Images must be **WebP**: convert them at <https://squoosh.app> (pick WebP, quality about 80) or with `cwebp -q 80 in.jpg -o out.webp`.
4. **List yourself.** Add `"yourname"` to the end of `content/portfolio-order.json` (mind the comma).
5. **Check it.** Open <http://localhost:3000/yourname> and every page in your menu.

Rules: only your own details, real links, and images you have the right to publish. The [Code of Conduct](CODE_OF_CONDUCT.md) applies.

## Open the pull request

```bash
git checkout -b add-yourname
git add content/yourname public/assets/yourname content/portfolio-order.json
git commit -m "feat: add yourname's portfolio"
git push -u origin add-yourname
```

Then open the pull request on GitHub, fill in the checklist, and post the link in **#review-requests** on [Discord](https://discord.gg/j22vEqEy4b). Your page goes live when it merges.

## If something goes wrong

| Problem | Fix |
|---|---|
| Windows: `npm.ps1 cannot be loaded because running scripts is disabled` | Run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` in PowerShell, or use Command Prompt instead. |
| `node -v` shows 18 or older | Install Node.js 20+ (see step 1) and open a new terminal. |
| `Port 3000 is in use` | Next.js picks the next free port; open the address it prints. |
| A page shows a broken image | The file is missing from `public/assets/yourname/` or the path in your JSON is wrong. |
| An image from Google Drive, Dropbox or OneDrive does not show | Those are links to a web page, not to an image file. Download the picture, convert it to WebP, put it in `public/assets/yourname/` and use its path, for example `/assets/yourname/about/photo.webp`. |
| `package-lock.json` changed in your pull request | `npm install` rewrote it. Undo that change (`git checkout origin/main -- package-lock.json`) so your pull request only adds your own files. |
| Your name is not on the landing page | Add your slug to `content/portfolio-order.json`. |
| `JSON.parse` error | A missing comma or quote in one of your JSON files. Paste it into <https://jsonlint.com>. |

Stuck? Ask in **#help** on [Discord](https://discord.gg/j22vEqEy4b).
