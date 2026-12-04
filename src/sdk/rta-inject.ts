/**
 * Injects the RTA On-Device Component into a staged channel (roku_deploy rta=true): copies the
 * bundled device files, adds the component to the scene, and adds RTA_componentOperation to the
 * scene and the listed components so their `m` can be read. Only the staging copy changes.
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { RokuError } from './errors.js';

const ASSETS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'rta');
const DEVICE_FILES = ['RTA_OnDeviceComponent.brs', 'RTA_OnDeviceComponent.xml', 'RTA_OnDeviceComponentTask.brs', 'RTA_OnDeviceComponentTask.xml', 'RTA_helpers.brs'];
const FUNCTION = '<function name="RTA_componentOperation" />';
const script = (uri: string) => `<script type="text/brightscript" uri="${uri}" />`;
const ODC_NODE = '<RTA_OnDeviceComponent id="rtaOdc" />';

function walk(dir: string, ext: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) walk(p, ext, out);
    else if (d.name.toLowerCase().endsWith(ext)) out.push(p);
  }
  return out;
}

/** The scene XML: the component named in CreateScene("..."), or the only one that extends Scene. */
export function findSceneXml(stagingDir: string): string {
  const xmls = walk(path.join(stagingDir, 'components'), '.xml');
  const named = walk(path.join(stagingDir, 'source'), '.brs')
    .map((f) => fs.readFileSync(f, 'utf8').match(/CreateScene\(\s*"([\w.]+)"\s*\)/i)?.[1])
    .find(Boolean);
  const componentName = (x: string) => fs.readFileSync(x, 'utf8').match(/<component\s[^>]*name\s*=\s*"([^"]+)"/i)?.[1];
  const byName = named && xmls.find((x) => componentName(x) === named);
  if (byName) return byName;
  const scenes = xmls.filter((x) => /<component\s[^>]*extends\s*=\s*"Scene"/i.test(fs.readFileSync(x, 'utf8')));
  if (scenes.length === 1) return scenes[0];
  throw new RokuError(
    'rta_scene_not_found',
    `Could not find the channel's scene component${named ? ` "${named}"` : ''} under components/ (${scenes.length} components extend Scene).`
  );
}

/** Adds RTA_componentOperation (and, for the scene, the ODC node) to one component XML. */
function patchComponent(file: string, withOdc: boolean, helpersUri: string): boolean {
  let s = fs.readFileSync(file, 'utf8');
  const before = s;
  if (!s.includes('RTA_componentOperation')) {
    if (/<\/interface>/i.test(s)) s = s.replace(/<\/interface>/i, `    ${FUNCTION}\n</interface>`);
    else s = s.replace(/(<component\s[^>]*>)/i, `$1\n<interface>\n    ${FUNCTION}\n</interface>`);
    if (!/RTA_helpers\.brs/i.test(s)) s = s.replace(/(<\/interface>)/i, `$1\n${script(helpersUri)}`);
  }
  if (withOdc && !s.includes('<RTA_OnDeviceComponent')) {
    if (/<children>/i.test(s)) s = s.replace(/<children>/i, `<children>\n    ${ODC_NODE}`);
    else if (/<children\s*\/>/i.test(s)) s = s.replace(/<children\s*\/>/i, `<children>\n    ${ODC_NODE}\n</children>`);
    else s = s.replace(/<\/component>/i, `<children>\n    ${ODC_NODE}\n</children>\n</component>`);
  }
  if (s === before) return false;
  if (!s.includes(FUNCTION) || (withOdc && !s.includes(ODC_NODE) && !before.includes('<RTA_OnDeviceComponent'))) {
    throw new RokuError('rta_inject_failed', `Could not patch ${path.basename(file)}: no <component> element found.`);
  }
  fs.writeFileSync(file, s);
  return true;
}

/**
 * Injects RTA into stagingDir. `components` are XML paths relative to the channel root whose `m`
 * should be readable; the scene is always included. Returns the scene and the files patched.
 */
export function injectRta(stagingDir: string, components: string[] = []): { scene: string; patched: string[] } {
  const root = path.resolve(stagingDir);
  const targets = components.map((c) => {
    const abs = path.resolve(root, c);
    const rel = path.relative(root, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel) || !abs.toLowerCase().endsWith('.xml') || !fs.existsSync(abs)) {
      throw new RokuError('bad_args', `rtaComponents entry "${c}" must be an existing component .xml inside rootDir.`);
    }
    return abs;
  });
  const componentsDir = path.join(root, 'components');
  fs.mkdirSync(componentsDir, { recursive: true });
  // A channel that already bundles RTA (in any folder) keeps its own copy: two would not compile.
  const bundled = walk(componentsDir, '.xml').some((x) => /<component\s[^>]*name\s*=\s*"RTA_OnDeviceComponent"/i.test(fs.readFileSync(x, 'utf8')));
  if (!bundled) for (const f of DEVICE_FILES) fs.copyFileSync(path.join(ASSETS, f), path.join(componentsDir, f));
  const helpers = walk(componentsDir, '.brs').find((f) => path.basename(f) === 'RTA_helpers.brs') ?? path.join(componentsDir, 'RTA_helpers.brs');
  const helpersUri = `pkg:/${path.relative(root, helpers).split(path.sep).join('/')}`;
  const scene = findSceneXml(root);
  const patched: string[] = [];
  if (patchComponent(scene, true, helpersUri)) patched.push(path.relative(root, scene));
  for (const t of targets) if (t !== scene && patchComponent(t, false, helpersUri)) patched.push(path.relative(root, t));
  return { scene: path.relative(root, scene), patched };
}
