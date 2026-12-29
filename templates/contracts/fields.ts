import { Type, type TProperties, type TSchema } from 'typebox';
import { Value } from 'typebox/value';

// Closed records all the way down. Shape validation never confers authority.
export const record = <P extends TProperties>(fields: P) => Type.Object(fields, { additionalProperties: false });
export const text = Type.String();
export const id = Type.String({ minLength: 1, maxLength: 512, pattern: '\\S' });
export const count = Type.Integer({ minimum: 0 });
export const flag = Type.Boolean();
export const nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
export const choices = (...options: string[]) => Type.Union(options.map(value => Type.Literal(value)));
export const matches = (schema: TSchema, input: unknown) => Value.Check(schema, input);
