import assert from "node:assert/strict";
import test from "node:test";
import { decodeTransportPlan } from "./transport-domain.ts";

test("a saved plan round trips without losing vehicle, route or assignment data", () => {
  const saved = {
    vehicles: [{ id: "vehicle-a", label: "מיניבוס", capacity: 12 }],
    routes: [
      {
        id: "pickup:tel-aviv",
        label: "תל אביב",
        pickupLocation: "תל אביב",
        vehicleId: "vehicle-a",
      },
    ],
    assignments: [{ guestId: "guest-a", routeId: "pickup:tel-aviv" }],
  };
  assert.deepEqual(decodeTransportPlan(saved), saved);
});

test("incomplete server data cannot replace the current plan", () => {
  assert.equal(decodeTransportPlan({ vehicles: [], routes: [] }), null);
  assert.equal(
    decodeTransportPlan({
      vehicles: [{ id: "vehicle-a", label: "מיניבוס", capacity: "12" }],
      routes: [],
      assignments: [],
    }),
    null,
  );
});
