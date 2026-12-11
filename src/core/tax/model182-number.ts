/**
 * Número de justificante del Modelo 182 (diseño de registro, posiciones 108-120 y 123-135): 13 cifras que empiezan por 182 y no son todo ceros después.
 * Aparte del formato del fichero para que el panel lo compruebe en el navegador sin cargar el resto.
 */
export const DECLARATION_NUMBER_LENGTH = 13;

export const isDeclarationNumber = (value: string): boolean => /^182\d{10}$/.test(value) && value !== '1820000000000';

/** «Apellidos y nombre» de la persona de contacto: el fichero tiene 40 posiciones. */
export const CONTACT_NAME_MAX_LENGTH = 40;
export const CONTACT_NAME_MIN_LENGTH = 3;
