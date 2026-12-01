# Agent Harness

Orquestador local de Claude Code, OpenAI Codex CLI y Antigravity CLI (AGY). Requiere Git y Node.js 22.18 o posterior. Las CLI se detectan en PATH y usan las sesiones ya iniciadas.

![Panel de Agent Harness con las cuotas de suscripción, la actividad de los agentes y el historial de ejecuciones](docs/agent-harness.png)

```sh
npm install
npm run dev
```

Abre http://127.0.0.1:4317. En PowerShell con ejecución de scripts deshabilitada, usa `npm.cmd`. Puedes cambiar el puerto con `HARNESS_PORT` y el directorio de datos con `HARNESS_DATA_DIR`.

1. Introduce una ruta y pulsa **Añadir repo** por cada repositorio del objetivo. El primero es el principal. Después selecciona el supervisor y el modo, y escribe el objetivo.
2. En **Configuración**, fija la reserva personal, los límites y el presupuesto de turnos. Puedes ajustar los límites durante una ejecución.
   En **Límites avanzados → Reparto del trabajo**, activa **Usar el presupuesto de la ejecución** para que ese perfil comparta los turnos globales sin un tope propio. Los turnos consumidos siguen registrados y se aplican los límites de cuota.
3. El backend ejecuta automáticamente `test`, `typecheck`, `check`, `lint` y `build` según estén definidos en el commit inicial. Los comandos modificados durante la ejecución se marcan como fallidos y se omiten los scripts de ciclo de vida `pre*` y `post*`.
4. Revisa los commits, los diffs y las verificaciones en **Cambios**. El resultado queda en `harness/<id>/integration` y en el worktree que muestra la aplicación. El checkout original conserva su rama y sus cambios locales.
   El supervisor puede seleccionar scripts de prueba de paquetes del workspace. El backend los valida y los ejecuta automáticamente tras cada integración. **Cambios → Ejecutar verificaciones ahora** permite repetir las comprobaciones sobre el estado actual. Ahí también se pueden añadir comandos personalizados para herramientas externas al proyecto.

El supervisor propone tareas, dependencias, criterios y correcciones. Los agentes intercambian acciones JSON y reciben su bandeja persistente al iniciar o reanudar un turno. El backend limita el número de turnos y reintentos, valida las rutas, crea los commits y revisa la admisión de cada proceso antes de lanzarlo. Cancelar detiene el árbol de procesos y conserva los checkpoints.

Cada repositorio tiene su propia rama de integración. Si seleccionas un repositorio que contiene otro, puedes añadir el segundo por su ruta aunque esté ignorado en el primero. Las tareas indican qué repositorio modifican y pueden depender de tareas de cualquier repositorio de la ejecución. En **Cambios** puedes ver los diffs, commits y verificaciones de cada uno. El comando de verificación personalizado se ejecuta en el principal. Los scripts npm autorizados se comprueban en todos.

## Fuentes de cuota y reglas de admisión

| Agente | Fuente de uso | Requisito de admisión |
| --- | --- | --- |
| Claude Code | `claude auth status` y lectura OAuth de cuota descrita por CodexBar | Cuenta Claude.ai, cuota vigente y Extra Usage desactivado. Si las credenciales ya no están accesibles en el archivo local o han caducado, la cuota pasa a `Unavailable` o `Stale`. |
| Codex | `codex app-server`, `account/read` y `account/rateLimits/read` | Sesión ChatGPT con cuota vigente. Los créditos disponibles requieren autorización por perfil. |
| AGY | `agy -p /usage --output-format json` con AGY 1.1.11 o superior | Informe vigente de Antigravity. Los turnos fuerzan `useG1Credits: false`. Cuando el informe omite cuenta y plan, se muestra esa ausencia y se aplica el límite al perfil local de AGY. |

El monitor consulta cada minuto, comparte lecturas recientes con el scheduler y respeta el enfriamiento tras un HTTP 429. Historial, gráficos y variación por ejecución muestran el consumo observado. El ritmo y el margen que reserva el scheduler son estimaciones.

### Perfiles y créditos

En **Configuración → Añadir perfil**, elige Codex, Claude Code o AGY y ponle un nombre. Copia el comando de inicio de sesión a una terminal aparte y después pulsa **Comprobar sesión**. Harness utiliza un directorio local distinto para cada perfil adicional. El scheduler puede cambiar de perfil para un turno posterior y reanuda cada sesión únicamente con su perfil original. La cuenta habitual sigue disponible.

En Codex y Claude Code, **Permitir tareas con créditos disponibles** autoriza el riesgo para ese perfil y cuenta. Los topes locales siguen activos. Harness bloquea Codex si el proveedor informa que ya no hay cuota incluida. También bloquea la cuenta cuando observa una bajada del saldo de Codex o un incremento del dato de consumo adicional de Claude. Puedes revisar la facturación y quitar ese bloqueo en el perfil. En AGY se siguen desactivando los créditos de Google One por turno.

Los proveedores pueden publicar los datos con retraso o sin saldo detallado. El cambio observado puede proceder de otra aplicación. Una petición en curso puede gastar créditos antes de que Harness reciba una señal. Las cuentas con cuota desconocida o desactualizada quedan fuera del scheduler.

### Referencias

[Claude Code headless](https://code.claude.com/docs/en/headless), [Claude Code status line](https://code.claude.com/docs/en/statusline), [Codex app-server](https://github.com/openai/codex/tree/main/codex-rs/app-server), [AGY headless](https://antigravity.google/docs/cli/headless), [AGY usage](https://antigravity.google/docs/cli/commands/usage), [AGY credits](https://antigravity.google/docs/cli/credits), [CodexBar](https://github.com/steipete/CodexBar), [Win-CodexBar](https://github.com/nesszer/Win-CodexBar).

## Verificación

```sh
npm run check
npm run build
npm test
node tests/live.ts
```

`npm test` usa agentes de prueba y verifica Git, mensajería persistente, revisión cruzada, pruebas npm y cancelación de procesos. `tests/live.ts` crea un repositorio aislado, ejecuta las CLI reales que admite el scheduler y guarda evidencias en `.harness/live`. La prueba devuelve código 2 si alguna de las tres cuentas queda fuera o la ejecución no llega a completarse. La aplicación conserva los worktrees para que puedas inspeccionarlos incluso después de una pausa o un conflicto.
