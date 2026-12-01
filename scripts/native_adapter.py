"""Install/restore reviewed native hooks and the renderer preload fix."""
from pathlib import Path
import argparse
import json
import platform
import sys

from renderer_adapter import BACKUP, digest, inside, profile_for, read_optional, renderer_plan, transact

ROOT = Path(__file__).resolve().parent.parent
NATIVE_PANEL_SYMBOLS = {
    '26.1117.31558': ('gq', 'I$', 'Nut', 'ce'),
    '26.1120.50957': ('Rq', '$$', 'Sct', 'de'),
}


def patch_new_native(original, version):
    text = original.decode('utf-8')
    route_uri, render_html, format_title, rpc_target = NATIVE_PANEL_SYMBOLS[version]
    bridge = 'require("./session-tabs-native.cjs")'
    replacements = [
        ('await this.initializeWebview(r.webview,"panel",r.onDidDispose,()=>{this.onPanelReady(r)}),i!=null&&(async()=>{',
         f'await {bridge}.attach(this,r,t.uri,i),await {bridge}.initializePanel(this,r,()=>this.initializeWebview(r.webview,"panel",r.onDidDispose,()=>{{this.onPanelReady(r)}})),i!=null&&(async()=>{{'),
        ('async handleMessage(t,r){switch(r.type){case"ready":case"request-app-server-state":break;',
         f'async handleMessage(t,r){{{bridge}.observe(this,t,r);switch(r.type){{case"ready":case"request-app-server-state":break;'),
        (f'async createNewPanel(){{let t={route_uri}("/extension/panel/new"),',
         f'async createNewPanel(){{if(await {bridge}.openFreshPanel(this))return;let t={bridge}.freshPanelUri({route_uri}("/extension/panel/new")),'),
        (f'case"navigate-in-new-editor-tab":{{let n={route_uri}(r.path);',
         f'case"navigate-in-new-editor-tab":{{if(r.path==="/extension/panel/new"&&await {bridge}.openFreshPanel(this,t,r.replaceCurrentEditor))break;let n={bridge}.freshPanelUri({route_uri}(r.path));'),
        ('startup:{reach:l=>n.handleStartupPhase(l)}',
         f'startup:{{reach:l=>{{n.handleStartupPhase(l),{bridge}.startupPhase(this,t,l)}}}}'),
        (f't.html=await {render_html}(this.extensionUri,t,this.webviewMetaTags(t)),s.start()',
         f't.html=await {render_html}(this.extensionUri,t,this.webviewMetaTags(t)),{bridge}.watchPanelStartup(t,s)'),
        (f'r.title={format_title}(u.get(i))', f'{bridge}.nativeTitle(this,r,{format_title}(u.get(i)))'),
        ('appServerManagers:this.hostedManager', f'appServerManagers:{bridge}.hostedManagers(this.hostedManager,t,{rpc_target})'),
    ]
    for anchor, _ in replacements:
        if text.count(anchor) != 1:
            raise ValueError('Codex editor structure does not match this adapter.')
    for anchor, replacement in replacements:
        text = text.replace(anchor, replacement)
    return text.encode('utf-8')


def patch_native(original, version='26.1021.22027'):
    if version in NATIVE_PANEL_SYMBOLS:
        return patch_new_native(original, version)
    if version != '26.1021.22027':
        raise ValueError('Unsupported native adapter version.')
    text = original.decode('utf-8')
    attach_anchor = 'i!=null&&this.registerOnDidDisposeForWebviewPanel(r,i),await this.initializeWebview(r.webview,"panel",r.onDidDispose,()=>{this.onPanelReady(r)})'
    message_anchor = 'async handleMessage(e,r){switch(r.type){case"ready":break;'
    new_anchor = 'async createNewPanel(){let e=F1("/extension/panel/new"),'
    navigate_anchor = 'case"navigate-in-new-editor-tab":{let n=F1(r.path);'
    startup_anchor = 'startup:{reach:c=>o.handleStartupPhase(c)}'
    watchdog_anchor = 'e.html=await this.getWebviewContent(e),s.start()'
    for anchor in [attach_anchor, message_anchor, new_anchor, navigate_anchor, startup_anchor, watchdog_anchor]:
        if text.count(anchor) != 1:
            raise ValueError('Codex editor structure does not match this adapter.')
    patched = text.replace(attach_anchor, 'i!=null&&this.registerOnDidDisposeForWebviewPanel(r,i),await require("./session-tabs-native.cjs").attach(this,r,e.uri,i),await require("./session-tabs-native.cjs").initializePanel(this,r,()=>this.initializeWebview(r.webview,"panel",r.onDidDispose,()=>{this.onPanelReady(r)}))')
    patched = patched.replace(message_anchor, 'async handleMessage(e,r){require("./session-tabs-native.cjs").observe(this,e,r);switch(r.type){case"ready":break;')
    patched = patched.replace(new_anchor, 'async createNewPanel(){if(await require("./session-tabs-native.cjs").openFreshPanel(this))return;let e=require("./session-tabs-native.cjs").freshPanelUri(F1("/extension/panel/new")),')
    patched = patched.replace(navigate_anchor, 'case"navigate-in-new-editor-tab":{if(r.path==="/extension/panel/new"&&await require("./session-tabs-native.cjs").openFreshPanel(this,e,r.replaceCurrentEditor))break;let n=require("./session-tabs-native.cjs").freshPanelUri(F1(r.path));')
    patched = patched.replace(startup_anchor, 'startup:{reach:c=>{o.handleStartupPhase(c),require("./session-tabs-native.cjs").startupPhase(this,e,c)}}')
    patched = patched.replace(watchdog_anchor, 'e.html=await this.getWebviewContent(e),require("./session-tabs-native.cjs").watchPanelStartup(e,s)')
    return patched.encode('utf-8')


def adapter_plan(extension, profile, helper=ROOT):
    package_file = inside(extension, 'package.json')
    package_bytes = read_optional(package_file)
    package = json.loads(package_bytes)
    if (package.get('publisher', '').lower() != 'openai' or package.get('name') != 'chatgpt'
            or package.get('version') != profile['version']):
        raise ValueError('Installed Codex identity or version changed.')
    source = inside(extension, 'out/extension.js')
    backup = inside(extension, 'out/extension.js.before-session-tabs')
    manifest = inside(extension, 'out/session-tabs-backup.json')
    bridge = inside(extension, 'out/session-tabs-native.cjs')
    current, saved, state_bytes, installed_bridge = map(read_optional, (source, backup, manifest, bridge))
    if current is None:
        raise ValueError('The native editor is missing.')
    bridge_source = (helper / 'native-bridge.cjs').read_bytes()
    expected = {package_file: package_bytes, source: current, backup: saved,
                manifest: state_bytes, bridge: installed_bridge}
    if digest(current) == profile['sourceSha256']:
        if any(value is not None for value in (saved, state_bytes, installed_bridge)):
            raise ValueError('Unexpected adapter files alongside the original Codex editor.')
        original, state, status = current, None, 'original'
    elif digest(current) == profile['patchedSourceSha256']:
        if saved is None or digest(saved) != profile['sourceSha256'] or state_bytes is None or installed_bridge is None:
            raise ValueError('The adapter is missing its verified original, manifest, or bridge.')
        state = json.loads(state_bytes)
        bridge_sha = digest(installed_bridge)
        if not isinstance(state, dict) or state.get('bridgeSha256') != bridge_sha:
            raise ValueError('The installed bridge does not match its manifest.')
        if bridge_sha == digest(bridge_source):
            status = 'attached'
        elif bridge_sha in profile.get('previousAttachmentBridgeSha256s', []):
            status = 'previous'
        else:
            raise ValueError('The installed bridge is not approved for this version of Codex.')
        original = saved
    else:
        raise ValueError('Native editor checksum does not match the reviewed profile.')

    renderer_changes, renderer_state, renderer_current = renderer_plan(
        extension, profile, state, expected=expected)
    if profile['renderer'] is None:
        expected[inside(extension, BACKUP)] = None
    patched = patch_native(original, profile['version'])
    if digest(patched) != profile['patchedSourceSha256']:
        raise ValueError('Patched editor checksum does not match the reviewed profile.')
    result = {'version': profile['version'], 'originalSha256': profile['sourceSha256'],
              'patchedSha256': profile['patchedSourceSha256'], 'bridgeSha256': digest(bridge_source),
              'renderer': renderer_state, 'formatVersion': 2}
    if state is not None and (
            not renderer_current or state != {**result, 'bridgeSha256': digest(installed_bridge)}):
        raise ValueError('The adapter manifest or renderer does not match this version.')
    # Save and read back the verified original before writing the patched editor.
    changes = {backup: original, **renderer_changes, bridge: bridge_source, source: patched,
               manifest: (json.dumps(result, indent=2) + chr(10)).encode()}
    return status, changes, expected


def attach(extension, profile, check=False, expected_token=None):
    if platform.system() != 'Darwin' or platform.machine() != 'arm64':
        raise ValueError('Attachment requires macOS with Apple silicon.')
    if profile.get('attachVerified') is not True:
        raise ValueError('Attachment has not been verified for this Codex version.')
    status, changes, expected = adapter_plan(extension, profile)
    def fingerprint(files):
        return [(str(file), digest(value) if value is not None else None)
                for file, value in files.items()]
    token = digest(json.dumps({'inputs': fingerprint(expected), 'writes': fingerprint(changes)}).encode())
    if not check:
        if expected_token != token:
            raise ValueError('Adapter input changed while awaiting confirmation.')
        if status != 'attached':
            transact(changes, expected=expected)
    return {'version': profile['version'], 'status': status, 'token': token}


def apply_staged(extension, profile, helper=ROOT):
    if profile.get('managedInstallVerified') is not True:
        raise ValueError('Built-in installation has not been verified for this Codex version.')
    status, changes, expected = adapter_plan(extension, profile, helper)
    if status != 'original':
        raise ValueError('Package preparation requires a clean original.')
    transact(changes, expected=expected)


def run():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--extension-dir', type=Path, required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--restore', action='store_true')
    mode.add_argument('--check', action='store_true')
    mode.add_argument('--inspect-attachment', action='store_true')
    mode.add_argument('--attach', metavar='PREFLIGHT_TOKEN')
    args = parser.parse_args()
    extension = args.extension_dir.resolve()
    package = json.loads(inside(extension, 'package.json').read_text())
    if package.get('publisher', '').lower() != 'openai' or package.get('name') != 'chatgpt':
        raise ValueError('Refusing to modify an unrelated extension.')
    profile = profile_for(ROOT, package['version'])
    if args.inspect_attachment or args.attach is not None:
        print(json.dumps(attach(extension, profile, args.inspect_attachment, args.attach)))
        return
    if not (args.check or args.restore):
        parser.error('Choose --check or --restore; use the VS Code command to attach tabs.')
    status, _, expected = adapter_plan(extension, profile)
    if args.restore:
        if status == 'original':
            raise ValueError('No adapter backup is installed.')
        source = inside(extension, 'out/extension.js')
        backup = inside(extension, 'out/extension.js.before-session-tabs')
        manifest = inside(extension, 'out/session-tabs-backup.json')
        bridge = inside(extension, 'out/session-tabs-native.cjs')
        changes = {source: expected[backup], bridge: None, backup: None, manifest: None}
        if profile['renderer'] is not None:
            renderer = inside(extension, profile['renderer']['path'])
            renderer_backup = inside(extension, BACKUP)
            changes.update({renderer: expected[renderer_backup], renderer_backup: None})
        transact(changes, expected=expected)
        print('Original Codex editor and renderer restored. Reload the VS Code window to activate them.')
        return

    print(json.dumps({'version': package['version'], 'compatible': True,
                      'alreadyInstalled': status != 'original', 'upToDate': status == 'attached',
                      'rendererFixInstalled': status != 'original' and profile['renderer'] is not None,
                      'tabsVerified': profile.get('tabsVerified') is True}))


if __name__ == '__main__':
    try:
        run()
    except (ValueError, OSError, KeyError, json.JSONDecodeError) as error:
        raise SystemExit(str(error))
