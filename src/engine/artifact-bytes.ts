import {closeSync,constants,fstatSync,lstatSync,openSync,readFileSync,realpathSync} from 'node:fs';
import {isAbsolute,resolve,sep} from 'node:path';

/** Check the directory and regular file before reading. The receipt and the
 * deterministic check must refer to the same bytes, even during replacement. */
export function artifactBytes(cwd:string,name:string,limit=Infinity) {
  if (!name || isAbsolute(name)) throw Error('A workspace-relative delivery path is required');
  const root=realpathSync(cwd);
  const file=resolve(root,name);
  if (!file.startsWith(root.endsWith(sep)?root:root+sep) || realpathSync(file)!==file) throw Error('Invalid output path');
  const initial=lstatSync(file);
  if(!initial.isFile() || initial.size>limit) throw Error('Unsupported output');
  const fd=openSync(file,constants.O_RDONLY | (constants.O_NOFOLLOW??0) | (constants.O_NONBLOCK??0));
  try {
    const current=()=>{
      const s=fstatSync(fd);
      return s.isFile() && s.dev===initial.dev && s.ino===initial.ino && s.size===initial.size && s.ctimeMs===initial.ctimeMs;
    };
    if(!current()) throw Error('Output changed before verification');
    const data=readFileSync(fd);
    if(!current() || data.length!==initial.size || realpathSync(file)!==file || lstatSync(file).ino!==initial.ino) throw Error('Output changed during verification');
    return data;
  } finally { closeSync(fd); }
}
