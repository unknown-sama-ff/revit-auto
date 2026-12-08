# Read-only MEP disconnects diagnostic

`revit_mep_disconnects` scans `MEPCurve` elements (ducts, pipes, cable trays, conduits) and MEP `FamilyInstance` elements for open physical `ConnectorType.End` connectors. It selectively adapts `FindMepDisconnectsHandler` from bimwright/rvt-mcp (`b44ee0b8032f0603f8e52656bc05ab43aa599263`, Apache-2.0) and requires the `readonly-mep-disconnects` native feature.

## Contract

- Required fields: `documentIdentity`, `expectedRevision`.
- Optional fields: `domain` (`all`, `hvac`, `piping`, `electrical`, `cableTrayConduit`; default `all`), `viewId` (explicit graphical model `View` ID; never defaults to `ActiveView`), `offset` (`>= 0`, default `0`), `limit` (`1..200`, default `50`).
- Connectors whose `IsConnected` or `Domain` read fails are counted under `unknownConnectorElements` / `unknownConnectorCount` and are never reported as open connectors. Logical/curve pseudo-connectors are excluded.

Status: offline implementation compiled for Revit 2027.3; native diagnostic acceptance against active MEP models remains pending. See [capability status](capability-status.md).

## Scoped connectivity acceptance

Use revit_mep_connectivity_acceptance when a reviewed inventory must stay connected across a scoped work package. Supply the pinned document identity and revision and 1–400 distinct expectedElementIds. Declare intentional open boundary ports and intentionally unwired electrical ports separately, with each element ID, connector ID and exact model-space point in millimetres. An undeclared open end is an internal break, even if its coordinates are near the boundary. A missing element, unreadable physical connector or conflicting declaration never earns a pass.

Optional expectedPairs require exact reciprocal physical endpoint links. Optional requiredReachability confirms that fromElementId and toElementId belong to the same reciprocal component inside the reviewed inventory. External connected ports are separately labelled; outside-scope systems are not certified. This is a pinned read-only operation.
