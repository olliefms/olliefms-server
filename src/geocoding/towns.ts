import type { Geocoder } from "./geocoder.js";
import { townNamed } from "./places.js";

// Finds the town of an address in the map of towns the server has with it, and
// asks nobody. A demo company's addresses are looked up here: strangers type
// them, most are made up, and the public geocoders are for real ones.
export const townGeocoder: Geocoder = {
  geocode: async (q) => {
    const town = q.country === "US" ? townNamed(q.city, q.state) : null;
    // The database knows two sources; this is the Census Bureau's data.
    return town && { ...town, source: "census", matchedAddress: `${town.label} (the town)` };
  },
};
