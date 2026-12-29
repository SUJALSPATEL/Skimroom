/**
 * Stops the process at the first attempt to reach anything but this computer.
 *
 * Load it with `node --import`. Child processes get it through NODE_OPTIONS, so the
 * evaluation cannot reach a provider even by mistake. Named pipes and loopback
 * addresses are allowed.
 */
import dns from "node:dns";
import net from "node:net";

export const BLOCKED_EXIT_CODE = 97;
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|::1|::ffff:127(?:\.\d{1,3}){3})$/i;

/** Whether a socket may connect to `host`. */
export const isLocal = (host) => host === undefined || LOOPBACK.test(host);

function stop(host) {
  process.stderr.write(`STOPPED: the offline evaluation tried to reach ${host}\n`);
  process.exit(BLOCKED_EXIT_CODE);
}

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  // Node passes its own normalized [options, callback] array between internals.
  const [first, second] = Array.isArray(args[0]) ? args[0] : args;
  const isObject = typeof first === "object" && first !== null;
  const isPipe = isObject
    ? first.path !== undefined && first.port === undefined
    : typeof first === "string" && Number.isNaN(Number(first));
  const host = isObject
    ? (first.host ?? undefined)
    : typeof second === "string"
      ? second
      : undefined;
  if (!isPipe && !isLocal(host)) {
    stop(host);
  }
  return connect.apply(this, args);
};

for (const target of [dns, dns.promises]) {
  const lookup = target.lookup;
  target.lookup = function (host, ...rest) {
    if (!isLocal(host)) {
      stop(host);
    }
    return lookup.call(this, host, ...rest);
  };
}
