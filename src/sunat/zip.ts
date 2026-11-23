import JSZip from 'jszip';

/** Empaqueta el XML firmado en el .zip que exige SUNAT (un único archivo). */
export async function zipXml(fileName: string, xml: string): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(`${fileName}.xml`, xml);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

/** Devuelve la primera entrada con la extensión pedida dentro de un .zip. */
export async function unzipFirstEntry(
  zipBuffer: Buffer,
  extension: string,
): Promise<{ name: string; content: string } | null> {
  const sufijo = extension.startsWith('.') ? extension.toLowerCase() : `.${extension.toLowerCase()}`;
  const zip = await JSZip.loadAsync(zipBuffer);
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue;
    if (!entry.name.toLowerCase().endsWith(sufijo)) continue;
    return { name: entry.name, content: await entry.async('string') };
  }
  return null;
}

/** Devuelve el primer XML encontrado dentro de un .zip (usado para la CDR). */
export async function unzipFirstXml(zipBuffer: Buffer): Promise<{ name: string; xml: string } | null> {
  const entrada = await unzipFirstEntry(zipBuffer, 'xml');
  return entrada ? { name: entrada.name, xml: entrada.content } : null;
}
