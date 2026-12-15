/**
 * onnxruntime-web creates its shared WASM memory with a 4 GB maximum. WebKit reserves a shared
 * memory's whole maximum up front and on iOS that can throw. The module only requires the
 * provided maximum to be <= the one it declares, so try 4 GB first and step down to 512 MB.
 * `globalThis.__inkWasmMaxPages` records what finally worked, for the on-screen log.
 */
const NEEDLE = "new WebAssembly.Memory({initial:256,maximum:65536,shared:!0})";

const HELPER = `
globalThis.__inkSharedMemory=function(initial){var e;for(var m of[65536,32768,16384,8192]){try{var mem=new WebAssembly.Memory({initial:initial,maximum:m,shared:true});globalThis.__inkWasmMaxPages=m;return mem}catch(x){e=x}}throw e};
`;

export function patchOrt(source) {
  const count = source.split(NEEDLE).length - 1;
  if (count !== 1) throw new Error(`patch-ort: expected exactly one shared Memory allocation, found ${count}; onnxruntime-web changed`);
  return HELPER + source.replace(NEEDLE, "globalThis.__inkSharedMemory(256)");
}
