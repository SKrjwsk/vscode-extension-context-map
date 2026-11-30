#!/usr/bin/env bash
# Packs the extension into dist/<publisher>.<name>-<version>.vsix without vsce or npm,
# then copies it to the repository root, replacing older versions there.
# Usage: ./build.sh
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
# Allowlist of root entries packed into the extension; tests, docs and build output stay out.
INCLUDED=(package.json README.md CHANGELOG.md LICENSE '*.js' lib media)

# values from package.json go into XML
manifest_field() {
    node -e 'const value = require(process.argv[1])[process.argv[2]]; const field = process.argv[3] ? value[process.argv[3]] : value; process.stdout.write(field === undefined ? "" : String(field).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"))' "$ROOT/package.json" "$1" "${2:-}"
}

NAME="$(manifest_field name)"
VERSION="$(manifest_field version)"
PUBLISHER="$(manifest_field publisher)"
DISPLAY_NAME="$(manifest_field displayName)"
DESCRIPTION="$(manifest_field description)"
ENGINE="$(manifest_field engines vscode)"
ICON="$(manifest_field icon)"

# explicit template: macOS mktemp without one ignores TMPDIR
STAGING="$(mktemp -d "${TMPDIR:-/tmp}/context-map-build.XXXXXX")"
trap 'rm -rf "$STAGING"' EXIT
mkdir "$STAGING/extension"
for pattern in "${INCLUDED[@]}"; do
    for entry in "$ROOT"/$pattern; do
        [ -e "$entry" ] || [ -L "$entry" ] || continue
        cp -R "$entry" "$STAGING/extension/"
    done
done
find "$STAGING/extension" -name .DS_Store -delete
# Node fs adapter used by the tests only; the extension reads files through vscode.workspace.fs
rm -f "$STAGING/extension/lib/file-source.js"

# zip stores the target of a symlink, so a link in the package would pack any file of the user
if [ -n "$(find "$STAGING/extension" -type l)" ]; then
    echo "Symlink in $ROOT, refusing to pack:" >&2
    find "$STAGING/extension" -type l | sed "s|^$STAGING/extension|$ROOT|" >&2
    exit 1
fi

# every relative require() of a packed file, the manifest entry point and the webview files must be in the package
node -e '
const fs = require("fs");
const path = require("path");
const base = process.argv[1];
const missing = [];
const exists = (file) => fs.existsSync(file) && fs.statSync(file).isFile();
const resolves = (target) => [target, target + ".js", path.join(target, "index.js")].some(exists);
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
  const full = path.join(dir, entry.name);
  return entry.isDirectory() ? walk(full) : [full];
});
for (const file of walk(base).filter((f) => f.endsWith(".js") && !f.includes(path.sep + "media" + path.sep))) {
  const source = fs.readFileSync(file, "utf8");
  for (const match of source.matchAll(/require\(\s*[\x27"](\.[^\x27"]*)[\x27"]\s*\)/g)) {
    if (!resolves(path.resolve(path.dirname(file), match[1]))) missing.push(path.relative(base, file) + " requires " + match[1]);
  }
}
const manifest = require(path.join(base, "package.json"));
for (const entry of [manifest.main, manifest.icon, "./media/graph.js", "./media/graph.css"].filter(Boolean)) {
  if (!resolves(path.resolve(base, entry))) missing.push("package needs " + entry);
}
if (missing.length) { console.error("Not in the package:\n  " + missing.join("\n  ")); process.exit(1); }
' "$STAGING/extension"

ICON_XML=""
ICON_ASSET=""
if [ -n "$ICON" ]; then
    ICON_XML="<Icon>extension/$ICON</Icon>"
    ICON_ASSET="<Asset Type=\"Microsoft.VisualStudio.Services.Icons.Default\" Path=\"extension/$ICON\" Addressable=\"true\" />"
fi

cat > "$STAGING/extension.vsixmanifest" <<XML
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="$NAME" Version="$VERSION" Publisher="$PUBLISHER" />
    <DisplayName>$DISPLAY_NAME</DisplayName>
    <Description xml:space="preserve">$DESCRIPTION</Description>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="$ENGINE" />
    </Properties>
    $ICON_XML
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    $ICON_ASSET
  </Assets>
</PackageManifest>
XML

cat > "$STAGING/[Content_Types].xml" <<XML
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".css" ContentType="text/css" />
  <Default Extension=".svg" ContentType="image/svg+xml" />
  <Default Extension=".png" ContentType="image/png" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
XML

mkdir -p "$ROOT/dist"
PACKAGE="$PUBLISHER.$NAME-$VERSION.vsix"
OUTPUT="$ROOT/dist/$PACKAGE"
rm -f "$OUTPUT"
(cd "$STAGING" && zip -qrX "$OUTPUT" "[Content_Types].xml" extension.vsixmanifest extension)

# exactly one package in the repository root: the current version
rm -f "$ROOT/$PUBLISHER.$NAME"-*.vsix
cp "$OUTPUT" "$ROOT/$PACKAGE"
echo "$ROOT/$PACKAGE"
