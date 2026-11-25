"""Builds dist/Kobo-Tester-<version>-windows.zip: the installer plus the app files.
Usage: python3 scripts/package.py"""
import json, os, zipfile

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
version = json.load(open(os.path.join(root, 'package.json')))['version']
top = f'Kobo-Tester-{version}'
os.makedirs(os.path.join(root, 'dist'), exist_ok=True)
out = os.path.join(root, 'dist', f'{top}-windows.zip')

def crlf(path):  # batch files must have Windows line endings
    data = open(path, 'rb').read()
    return data.replace(b'\r\n', b'\n').replace(b'\n', b'\r\n')

with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    z.writestr(f'{top}/Install Kobo Tester.cmd', crlf(os.path.join(root, 'installer', 'Install Kobo Tester.cmd')))
    z.writestr(f'{top}/README.txt', (
        f'Kobo Tester {version}\r\n\r\n'
        '1. Make sure Node.js 18 or newer is installed (https://nodejs.org, LTS version).\r\n'
        '2. Double-click "Install Kobo Tester.cmd".\r\n'
        '3. Start Kobo Tester from the Start menu or the desktop shortcut.\r\n\r\n'
        'Installing again (e.g. a newer version) replaces the app; your forms and test entries\r\n'
        'in %USERPROFILE%\\.kobo-tester are kept. Uninstall from Settings > Apps.\r\n'))
    z.writestr(f'{top}/app/VERSION', version)
    for f in ['server.cjs', 'launch.cjs', 'package.json', 'LICENSE', 'README.md', 'app.ico']:
        z.write(os.path.join(root, f), f'{top}/app/{f}')
    for d, _, files in os.walk(os.path.join(root, 'public')):
        for f in files:
            if f.startswith('__'):
                continue
            full = os.path.join(d, f)
            z.write(full, f'{top}/app/' + os.path.relpath(full, root).replace(os.sep, '/'))
print(out, os.path.getsize(out), 'bytes')
