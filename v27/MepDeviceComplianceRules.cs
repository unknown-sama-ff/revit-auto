namespace RevitAutoV27;

internal static class MepDeviceComplianceRules
{
    internal sealed record SprinklerCheckInput(
        long ElementId,
        string OrientationKind, // "upright" | "pendent"
        double DeflectorZMm,
        double BranchPipeZMm,
        double AxisZ, // unit vector Z of deflector/spray orientation (+1 upright, -1 pendent)
        double? SoffitZMm = null,
        double? ObstructingDuctBottomZMm = null,
        double? ObstructingDuctWidthMm = null);

    internal sealed record ComplianceIssue(string Code, string Message);

    internal sealed record ComplianceResult(long ElementId, bool Passed, ComplianceIssue[] Issues);

    internal sealed record SmokeDetectorCheckInput(
        long ElementId,
        double MountBaseZMm,
        double SoffitZMm,
        double BodyAxisZ,
        double ToleranceMm = 5.0);

    internal sealed record ValveSubstitutionCheckInput(
        string ValveTag,
        double RequiredPnBar,
        double ActualPnBar,
        double RequiredFaceToFaceMm,
        double ActualFaceToFaceMm,
        double FaceToFaceToleranceMm = 1.0);

    // GB 50084: upright sprinkler deflector 75-150 mm below slab soffit; pendent required under duct width > 1200 mm (7.2.3).
    internal static ComplianceResult CheckSprinkler(SprinklerCheckInput input)
    {
        if (input is null || input.ElementId <= 0 ||
            !double.IsFinite(input.DeflectorZMm) || !double.IsFinite(input.BranchPipeZMm) || !double.IsFinite(input.AxisZ))
            throw new BridgeException("invalid_device_compliance_input", "Sprinkler compliance check requires positive elementId and finite coordinates.");

        var issues = new List<ComplianceIssue>();
        if (string.Equals(input.OrientationKind, "upright", StringComparison.OrdinalIgnoreCase))
        {
            if (input.DeflectorZMm <= input.BranchPipeZMm)
                issues.Add(new("upright_below_pipe", $"Upright sprinkler {input.ElementId} deflector ({input.DeflectorZMm:F1} mm) is not above branch pipe ({input.BranchPipeZMm:F1} mm)."));
            if (input.AxisZ < 0.99)
                issues.Add(new("upright_inverted", $"Upright sprinkler {input.ElementId} orientation axisZ={input.AxisZ:F3} must point upward (>= 0.99)."));
            if (input.SoffitZMm is double soffitZ && double.IsFinite(soffitZ))
            {
                var drop = soffitZ - input.DeflectorZMm;
                if (drop < 75.0 || drop > 150.0)
                    issues.Add(new("upright_soffit_clearance_out_of_range",
                        $"Upright sprinkler {input.ElementId} deflector-to-soffit distance is {drop:F1} mm (GB 50084 requires 75-150 mm)."));
            }
            if (input.ObstructingDuctWidthMm is double ductW && double.IsFinite(ductW) && ductW > 1200.0)
                issues.Add(new("wide_duct_requires_pendent",
                    $"Obstructing duct width {ductW:F1} mm > 1200 mm requires supplemental pendent sprinkler below duct (GB 50084 7.2.3)."));
        }
        else if (string.Equals(input.OrientationKind, "pendent", StringComparison.OrdinalIgnoreCase))
        {
            if (input.DeflectorZMm >= input.BranchPipeZMm)
                issues.Add(new("pendent_above_pipe", $"Pendent sprinkler {input.ElementId} deflector ({input.DeflectorZMm:F1} mm) is not below branch pipe ({input.BranchPipeZMm:F1} mm)."));
            if (input.AxisZ > -0.99)
                issues.Add(new("pendent_inverted", $"Pendent sprinkler {input.ElementId} orientation axisZ={input.AxisZ:F3} must point downward (<= -0.99)."));
            if (input.ObstructingDuctBottomZMm is double ductBottom && double.IsFinite(ductBottom) && input.DeflectorZMm >= ductBottom)
                issues.Add(new("pendent_not_below_duct",
                    $"Supplemental pendent sprinkler {input.ElementId} deflector ({input.DeflectorZMm:F1} mm) must sit below duct bottom ({ductBottom:F1} mm)."));
        }
        else
        {
            throw new BridgeException("invalid_device_compliance_input", "OrientationKind must be 'upright' or 'pendent'.");
        }

        return new(input.ElementId, issues.Count == 0, [.. issues]);
    }

    internal static ComplianceResult CheckSmokeDetector(SmokeDetectorCheckInput input)
    {
        if (input is null || input.ElementId <= 0 ||
            !double.IsFinite(input.MountBaseZMm) || !double.IsFinite(input.SoffitZMm) ||
            !double.IsFinite(input.BodyAxisZ) || !double.IsFinite(input.ToleranceMm) || input.ToleranceMm < 0)
            throw new BridgeException("invalid_device_compliance_input", "Smoke detector compliance check requires finite values.");

        var issues = new List<ComplianceIssue>();
        var gap = Math.Abs(input.SoffitZMm - input.MountBaseZMm);
        if (gap > input.ToleranceMm)
            issues.Add(new("detector_not_flush_with_soffit",
                $"Smoke detector {input.ElementId} mount base deviates from soffit by {gap:F1} mm (tolerance {input.ToleranceMm:F1} mm)."));
        if (input.BodyAxisZ > -0.99)
            issues.Add(new("detector_inverted",
                $"Smoke detector {input.ElementId} body axisZ={input.BodyAxisZ:F3} must face downward (<= -0.99)."));

        return new(input.ElementId, issues.Count == 0, [.. issues]);
    }

    internal static void RequireValveCompliance(ValveSubstitutionCheckInput input)
    {
        if (input is null || string.IsNullOrWhiteSpace(input.ValveTag) ||
            !double.IsFinite(input.RequiredPnBar) || !double.IsFinite(input.ActualPnBar) ||
            !double.IsFinite(input.RequiredFaceToFaceMm) || !double.IsFinite(input.ActualFaceToFaceMm) ||
            !double.IsFinite(input.FaceToFaceToleranceMm) ||
            input.RequiredPnBar <= 0 || input.ActualPnBar <= 0 ||
            input.RequiredFaceToFaceMm <= 0 || input.ActualFaceToFaceMm <= 0 || input.FaceToFaceToleranceMm < 0)
            throw new BridgeException("invalid_valve_compliance", "Valve compliance requires positive pressure ratings and face-to-face dimensions.");

        if (input.ActualPnBar < input.RequiredPnBar)
            throw new BridgeException("valve_pressure_rating_insufficient",
                $"Valve '{input.ValveTag}': PN{input.ActualPnBar:G} cannot substitute for required PN{input.RequiredPnBar:G}.");

        var diff = Math.Abs(input.ActualFaceToFaceMm - input.RequiredFaceToFaceMm);
        if (diff > input.FaceToFaceToleranceMm)
            throw new BridgeException("valve_face_to_face_mismatch",
                $"Valve '{input.ValveTag}': actual face-to-face {input.ActualFaceToFaceMm:F1} mm differs from required {input.RequiredFaceToFaceMm:F1} mm by {diff:F1} mm.");
    }
}
