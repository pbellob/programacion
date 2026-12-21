# Ritmo · plan de entrenamiento de patinaje

PWA en español para acompañar un plan de 12 semanas de patinaje artístico sobre ruedas. Está hecha con HTML, CSS y JavaScript sin dependencias de servidor. El contenido de ejercicios, tiempos, fases y videos vive en `plan.json`; el progreso y las preferencias se guardan en el dispositivo.

## Ejecutar en local

```bash
cd Rutina
python3 -m http.server 4173 --bind 0.0.0.0
```

Abre `http://localhost:4173`. Para instalarla en el teléfono, publícala bajo HTTPS y usa «Añadir a pantalla de inicio». El service worker almacena la app y `plan.json` para uso sin conexión; los videos requieren internet.

Para comprobar fechas del calendario sin cambiar el reloj, se admite temporalmente el parámetro `?fecha=AAAA-MM-DD`, por ejemplo `?fecha=2026-12-22`. Si no se incluye, se usa el reloj del dispositivo en la zona `America/Bogota`.

## Pruebas

```bash
npm test
```

## Datos

- `plan.json`: sesiones, fases, ejercicios, instrucciones, videos y calendario semanal.
- Historial, sesión en curso, fase, criterios y enlaces de video personalizados se guardan en `localStorage`.
- En Progreso se pueden exportar e importar los datos como un respaldo JSON.
