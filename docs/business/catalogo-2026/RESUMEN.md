# Extracción de productos de los catálogos PDF (2026-12-02)

Archivos:

- `productos_catalogo.json`: `meta` (fuentes, conteos y notas generales) e `items` (un registro por artículo o variante).
- `productos_catalogo.csv`: los mismos registros en una tabla (UTF-8, se abre en Excel). Los atributos van en columnas separadas.

Son datos crudos para revisión, no reglas de negocio. Se cargaron en Render el 2026-12-03 con el script
`npm run catalog:load` ([CARGA-CATALOGO.md](../../deployment/CARGA-CATALOGO.md)). Las 75 fichas que quedaron
incompletas, con su motivo, están en [REVISION-FICHAS.md](REVISION-FICHAS.md).

## Conteo por PDF

| PDF       | Páginas | Registros | Repetidos | Productos distintos | Con aviso |
| --------- | ------: | --------: | --------: | ------------------: | --------: |
| ANILLOS   |      76 |       117 |         0 |                 114 |         6 |
| ARETES    |      30 |        95 |         1 |                  94 |         3 |
| CHARMS    |      76 |       409 |         2 |                 402 |         6 |
| COLLARES  |      70 |       117 |        23 |                  87 |        45 |
| DIJES     |     104 |       501 |         6 |                 467 |        61 |
| PULSERAS  |      84 |       126 |         2 |                 124 |         7 |
| **Total** |     440 | **1.365** |        34 |           **1.288** |       128 |

Cómo leer las columnas:

- **Registros:** cada variante cuenta por separado. Por ejemplo, las 23 iniciales cuentan como 23 registros.
- **Repetidos:** la misma etiqueta ya aparece en otra página.
- **Productos distintos:** valores distintos de `product_group`, sin contar los repetidos.

## Datos que faltan en los PDF

- **SKU y código de barras:** no aparecen en ningún catálogo. `sku_or_code` es `null` en todos los registros.
- **Peso y talla:** no figuran en las etiquetas. Solo hay tallas en COLLARES p.68 (mediano y grande).
- **Material:** no está en las etiquetas. La página 2 de cada catálogo dice "Plata S925 con sello ALE". DIJES no tiene esa página, así que su material queda en `null`.
- **Largo de los collares:** se tomó del texto vertical "LARGO CADENA". En 6 registros la página no muestra el número.
- **LIBRA (DIJES p.95):** el precio es ilegible porque hay dos textos de precio superpuestos.

## Ambigüedades para decidir

1. **Marca "PANDORA":** aparece en muchos nombres de producto. Hay que confirmar si se usará así en el sistema o si se quitará.
2. **Recargo por talla en PULSERAS (p.83):** las tallas 16 a 20 van al precio del catálogo y las tallas 21 a 23 cuestan Bs.30 más. No se aplicó a ningún registro.
3. **COLLARES p.43:** la etiqueta dice "PULSERA CORONA PANDORA", pero la foto muestra un collar.
4. **Repeticiones:**
   - Los mini colgantes y medallones de COLLARES p.10 a p.12 son los mismos que en CHARMS p.69, p.70 y p.19.
   - En esas páginas el "Medallón Mariposa" cuesta Bs.310, y en CHARMS p.70 cuesta Bs.285.
   - El "Petite para colgante locket" se repite en COLLARES p.21 a p.23. Son 5 diseños sin nombre, a Bs.110 cada uno.
   - El joyero rosado (Bs.620) está al final de 5 de los 6 PDF.
5. **Misma etiqueta para dos fotos en la misma página:** DIJES p.26 y DIJES p.38. Puede tratarse de dos diseños distintos.
6. **Mismo nombre con distinto precio:** "Anillo Libélula Resplandeciente" cuesta Bs.350 en ANILLOS p.40 y Bs.330 en p.44.
7. **Iniciales (DIJES p.96 y CHARMS p.72 a p.75):** faltan letras en las fotos.
   - DIJES no muestra M, N ni Q.
   - CHARMS no muestra A, O, Q ni R.
8. **Errores de escritura del propio PDF:** se conservan tal como están impresos en `name_as_printed` y se marcan en `review_flags`. Algunos ejemplos:
   - BRILLATE, MÁMA, GURADIÁN, IFFEL, WINNE, ESFÉRA, FILIGRAMA
   - "FUERZA ANTERIOR" y "TRÉBOLY MARQUITA"
9. **Pocas fotos sin texto propio:** el tamaño, el color o el diseño exacto de esas piezas solo puede confirmarse mirando la foto.

## Método

- Las páginas se renderizaron a alta resolución y se leyeron con OCR de Windows en dos pasadas distintas.
- Las diferencias entre las dos pasadas y las etiquetas dudosas se revisaron con recortes ampliados.
- CHARMS se transcribió a mano porque su texto gris no se lee bien con OCR.
- No se inventaron datos: lo que no está en el PDF queda en `null`.
