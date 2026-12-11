/** El primer valor de un parámetro de la URL (`?pedido=…`) que llega a una página, o `''` si no viene: con el parámetro repetido manda el primero. */
export const firstParam = (value: string | string[] | undefined): string => (Array.isArray(value) ? (value[0] ?? '') : (value ?? ''));

/** El número de página de un listado (`?cerrados=2`): de 1 a 999 en cifras; cualquier otra cosa, la página 1. */
export const pageParam = (value: string | string[] | undefined): number => {
  const text = firstParam(value);
  return /^[1-9]\d{0,2}$/.test(text) ? Number(text) : 1;
};
