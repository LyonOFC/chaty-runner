# Chaty Runner

El motor de **Chaty Host**: ejecuta los bots de verdad (descarga el repositorio, `npm install`, enciende, apaga, reinicia y actualiza). Se conecta **hacia** el panel, así que no abre puertos ni necesita IP pública.

Necesita una máquina **siempre encendida** con `node` (18+), `npm` y `git`: un VPS, una PC o Termux.

## Usarlo (Termux)
```bash
pkg install nodejs git -y
git clone https://github.com/LyonOFC/chaty-runner.git && cd chaty-runner
cp config.example.json config.json    # pon ahí HOST_URL (tu panel) y RUNNER_KEY
termux-wake-lock
node runner.js
```
Cuando salga `Conectado al panel ✔`, en el panel el Motor pasa a **En línea**. Al reiniciarlo, vuelve a encender solo los bots que estaban encendidos.

`config.json` no se sube a GitHub (está en `.gitignore`): ahí va tu clave.

## Seguridad
- Los bots son código de otras personas: no lo corras en una máquina con cosas tuyas importantes.
- Cada bot recibe un entorno limpio (no ve `RUNNER_KEY`) y 256 MB de memoria de Node.
- Las órdenes del panel vienen firmadas con `RUNNER_KEY`; el runner ignora las que no lo estén.
- Solo puede ver y borrar archivos dentro de la carpeta de cada bot.
