export interface BuildingData {
  id: string;
  /** Flattened outer ring in local XZ meters: [x0, z0, x1, z1, ...] */
  ring: number[];
  /** Optional inner courtyard rings */
  holes?: number[][];
  /** Final rendered height in meters */
  height: number;
  /** Base min_height in meters */
  minHeight: number;
  /** Explicit provenance of height value */
  heightSource: 'osm-height' | 'osm-levels' | 'estimated';
  levels?: number;
  buildingType: string;
  /** Optional semantic category (school, university, hospital, mosque, mall, station, etc.) */
  category?: string;
  name?: string;
  address?: string;
  roofColor?: string;
  wallColor?: string;
  roofShape?: string;
}

export interface RoadData {
  id: string;
  /** Flattened polyline in local XZ meters: [x0, z0, x1, z1, ...] */
  points: number[];
  highway: string;
  width: number;
  name?: string;
  lanes?: number;
  surface?: string;
  bridge?: boolean;
  tunnel?: boolean;
  oneway?: boolean;
}

export interface RailwayData {
  id: string;
  points: number[];
  kind: 'rail' | 'light_rail' | 'narrow_gauge' | 'service' | 'yard';
  width: number;
  bridge?: boolean;
  tunnel?: boolean;
  name?: string;
}

export interface AerowayData {
  id: string;
  kind: 'runway' | 'taxiway' | 'apron' | 'terminal';
  /** Line points for runway/taxiway OR closed ring for apron */
  points: number[];
  isPolygon: boolean;
  width: number;
  name?: string;
}

export interface AreaData {
  id: string;
  /** Flattened outer ring in local XZ meters */
  ring: number[];
  holes?: number[][];
  kind: 'park' | 'forest' | 'grass' | 'water' | 'plaza' | 'pitch' | 'cemetery' | 'parking' | 'platform';
  name?: string;
}

export interface WaterwayData {
  id: string;
  points: number[];
  kind: 'river' | 'canal' | 'stream';
  width: number;
  name?: string;
}

export interface LandmarkData {
  id: string;
  name: string;
  category: string;
  x: number;
  z: number;
  lat: number;
  lon: number;
  recommendedDistance: number;
  hasCustomModel?: boolean;
  modelType?: 'shah_abbas' | 'alexander_nevski' | 'huseyniyye' | 'nizami_mausoleum' | 'karvansaray' | 'railway_station';
}

export interface ChunkData {
  cx: number;
  cz: number;
  chunkSize: number;
  buildings: BuildingData[];
  roads: RoadData[];
  areas: AreaData[];
  waterways: WaterwayData[];
  railways: RailwayData[];
  aeroways: AerowayData[];
}

export interface ElevationGridData {
  source: string;
  attribution: string;
  isReal: boolean;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  cols: number;
  rows: number;
  baseElevation: number;
  minElevation: number;
  maxElevation: number;
  /** Preview grid uses triangle interpolation exactly matching the tiled mesh. */
  preview?: boolean;
  verticalDatum?: string;
  /** Row-major array from minZ (north) to maxZ (south), minX to maxX */
  heights: number[];
}

export interface BoundaryData {
  osmRelationId: string;
  name: string;
  nameEn: string;
  adminLevel: string;
  wikidata?: string;
  wikipedia?: string;
  areaKm2: number;
  bbox: {
    minLat: number;
    maxLat: number;
    minLon: number;
    maxLon: number;
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
    widthKm: number;
    heightKm: number;
  };
  outerRingsXZ: number[][];
  innerRingsXZ: number[][];
  source: string;
  fetchedAt: string;
}

export interface ChunkIndexEntry {
  cx: number;
  cz: number;
  key: string;
  buildings: number;
  roads: number;
  areas: number;
  waterways: number;
  railways: number;
  aeroways: number;
}

export interface CityManifest {
  points?:Array<{id:number,x:number,z:number,kind:string}>;
  city: string;
  country: string;
  boundaryRelationId: string;
  boundaryAreaKm2: number;
  originLat: number;
  originLon: number;
  originElevation: number;
  chunkSize: number;
  /** Present when a prepared satellite ground mosaic is bundled (see scripts/fetch-satellite.py). */
  satellite?: {
    source: string;
    credit: string;
    licence: string;
    licenceUrl: string;
    acquired: string;
    note: string;
  };
  bounds: {
    minLat: number;
    maxLat: number;
    minLon: number;
    maxLon: number;
    minX: number;
    maxX: number;
    minZ: number;
    maxZ: number;
  };
  chunks: ChunkIndexEntry[];
  stats: {
    totalBuildings: number;
    buildingsWithOsmHeight: number;
    buildingsWithOsmLevels: number;
    buildingsEstimatedHeight: number;
    buildingsWithAddress: number;
    buildingsWithName: number;
    publicBuildings: {
      schools: number;
      universities: number;
      hospitals: number;
      worship: number;
      shopping: number;
      civic: number;
      historic: number;
      stations: number;
    };
    totalRoads: number;
    totalRoadKm: number;
    roadsByClass: Record<string, number>;
    totalAreas: number;
    totalParks: number;
    totalWaterways: number;
    totalWaterwayKm: number;
    totalRailways: number;
    totalRailwayKm: number;
    totalAeroways: number;
    totalLandmarks: number;
    osmSource: string;
    fetchedAt: string;
  };
  coverage: {
    totalBoundaryGridCells: number;
    processedGridCells: number;
    boundaryCoveragePct: number;
    cellsWithBuildings: number;
    cellsWithRoadsOnly: number;
    cellsWithAnyOsmData: number;
    emptyBoundaryCells: number;
    buildingCoveragePct: number;
    tileCountTotal: number;
    tileCountSucceeded: number;
    missingNote: string;
  };
  landmarks: LandmarkData[];
  elevation: {
    available: boolean;
    source: string;
    attribution: string;
    isReal: boolean;
    baseElevation: number;
    minElevation: number;
    maxElevation: number;
  };
}
