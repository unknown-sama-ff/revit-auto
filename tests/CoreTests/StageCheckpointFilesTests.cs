using RevitAutoV27;

internal static class StageCheckpointFilesTests
{
    private static readonly DateTimeOffset At = new(2026, 1, 2, 3, 4, 5, TimeSpan.Zero);

    private static void Fixture(Action<string, string> body)
    {
        var folder = Directory.CreateTempSubdirectory("stage-save-");
        try
        {
            var model = Path.Combine(folder.FullName, "合成.rvt");
            File.WriteAllText(model, "model before save");
            body(Path.Combine(folder.FullName, "settings"), model);
        }
        finally { folder.Delete(recursive: true); }
    }

    private static void Reject(Action action)
    {
        try { action(); }
        catch (Exception e) when (StageCheckpointFiles.StorageError(e)) { return; }
        throw new Exception("Unsafe checkpoint accepted.");
    }

    internal static void Run(Action<string, Action> test)
    {
        test("checkpoint preference is opt-in, bounded and independent", () => Fixture((dir, _) =>
        {
            if (StageCheckpointSavePreference.Read(dir) != new StageCheckpointSaveSettings(false, 10) || Directory.Exists(dir))
                throw new Exception("Reads cannot create a preference.");
            if (!ModelingModePreference.Write(dir, "coordination", 2250) || !StageCheckpointSavePreference.Write(dir, true, 50) ||
                StageCheckpointSavePreference.Write(dir, false, 0) || StageCheckpointSavePreference.Write(dir, false, 51) ||
                StageCheckpointSavePreference.Read(dir) != new StageCheckpointSaveSettings(true, 50) ||
                ModelingModePreference.Read(dir) != new CoordinationSettings("coordination", 2250))
                throw new Exception("Preference changed another setting or accepted an invalid cap.");
            foreach (var invalid in new[] {
                "{", """{"enabled":true,"maxBackups":10}""", """{"schemaVersion":2,"enabled":true,"maxBackups":10}""",
                """{"schemaVersion":1,"enabled":"true","maxBackups":10}""", """{"schemaVersion":1,"enabled":true,"maxBackups":51}""",
                """{"schemaVersion":1,"enabled":false,"enabled":true,"maxBackups":1}""" })
            {
                File.WriteAllText(Path.Combine(dir, StageCheckpointSavePreference.FileName), invalid);
                if (StageCheckpointSavePreference.Read(dir) != new StageCheckpointSaveSettings())
                    throw new Exception("Malformed or ambiguous preference enabled automatic saves.");
            }
        }));

        test("old consent stays fast-only; a new explicit scope persists and can be revoked before use", () => Fixture((dir, _) =>
        {
            var key = StageCheckpointSavePreference.FileName;
            bool Auto(string mode) => StageCheckpointSaveRules.Authorized(StageCheckpointSavePreference.Read(dir), mode, null);
            if (!StageCheckpointSavePreference.Write(dir,true) || !Auto("fast") || Auto("precision")) throw new Exception("Legacy consent expanded.");
            if (!StageCheckpointSavePreference.Write(dir,true,10,StageCheckpointSavePreference.FastAndPrecision) ||
                !Auto("fast") || !Auto("precision")) throw new Exception("Both-mode consent lost.");
            if (StageCheckpointSavePreference.Write(dir,true,10,"all") || !Auto("precision")) throw new Exception("Invalid scope changed persisted consent.");
            if (!StageCheckpointSavePreference.Write(dir,false) || Auto("fast") || Auto("precision")) throw new Exception("Revoked consent remains enabled.");
            foreach(var scope in new[]{"null","2","\"unknown\"", "\"fast_only\",\"modeScope\":\"fast_and_precision\""}) {
                File.WriteAllText(Path.Combine(dir,key), "{\"schemaVersion\":1,\"enabled\":true,\"maxBackups\":10,\"modeScope\":" + scope + "}");
                if(Auto("fast") || Auto("precision")) throw new Exception("Malformed scope failed open.");
            }
        }));

        test("checkpoint verification precedes save and receipt is model-scoped", () => Fixture((dir, model) =>
        {
            var sourceHash = DocumentLifecycleStore.ShaFile(model);
            using var backup = StageCheckpointFiles.CreateVerified(model, "阶段_A-1", At);
            if (Path.GetFileName(backup.BackupPath) != "合成-阶段_A-1-20260102-030405.rvt" ||
                backup.Sha256 != sourceHash || backup.Bytes != new FileInfo(model).Length ||
                !StageCheckpointFiles.SourceStillMatches(backup)) throw new Exception("Pre-save bytes not verified.");
            File.WriteAllText(model, "model after save!");
            if (StageCheckpointFiles.SourceStillMatches(backup) || DocumentLifecycleStore.ShaFile(backup.BackupPath) != sourceHash)
                throw new Exception("Source drift or backup overwrite.");
            var saved = At.AddSeconds(1);
            var result = StageCheckpointFiles.RecordAndPrune(dir, backup, 1, saved);
            var other = Path.Combine(Path.GetDirectoryName(model)!, "other.rvt");
            File.Copy(model, other);
            if (result != new StageCheckpointCleanup(true, 0, 0, null) ||
                StageCheckpointSavePreference.Read(dir, model) != new StageCheckpointSaveSettings(false, 10, backup.BackupPath, saved) ||
                StageCheckpointSavePreference.Read(dir, other).LastBackupPath is not null ||
                StageCheckpointSavePreference.Read(dir).LastSavedUtc is not null)
                throw new Exception("Receipt missing or leaked across models.");
        }));

        test("checkpoint rejects traversal, empty models and name collisions without replacing files", () => Fixture((_, model) =>
        {
            foreach (var stage in new[] { "", "a.b", "../bad", @"a\b", "a:b", new string('x', 49) })
                Reject(() => StageCheckpointFiles.CreateVerified(model, stage, At).Dispose());
            var folder = Directory.CreateDirectory(Path.Combine(Path.GetDirectoryName(model)!, "_checkpoints"));
            var manual = Path.Combine(folder.FullName, "合成-test-20260102-030405.rvt");
            File.WriteAllText(manual, "manual");
            Reject(() => StageCheckpointFiles.CreateVerified(model, "test", At).Dispose());
            File.WriteAllText(model, "");
            Reject(() => StageCheckpointFiles.CreateVerified(model, "empty", At).Dispose());
            if (File.ReadAllText(manual) != "manual" || folder.GetFiles().Length != 1)
                throw new Exception("Manual file changed or temporary artifact leaked.");
        }));

        test("checkpoint retention trusts only unchanged owned backups and never manual lookalikes", () => Fixture((dir, model) =>
        {
            string Save(int index, int cap, StageCheckpointCleanup expected)
            {
                using var copy = StageCheckpointFiles.CreateVerified(model, "step", At.AddMinutes(index));
                var result = StageCheckpointFiles.RecordAndPrune(dir, copy, cap, At.AddMinutes(index).AddSeconds(1));
                if (result != expected) throw new Exception("Unexpected retention outcome: " + result);
                return copy.BackupPath;
            }
            var older = Save(0, 3, new(true, 0, 0, null));
            var custom = Save(1, 3, new(true, 0, 0, null));
            var manual = Path.Combine(Path.GetDirectoryName(older)!, "合成-step-20260101-030405.rvt");
            File.Copy(older, manual);
            var written = File.GetLastWriteTimeUtc(custom);
            File.WriteAllText(custom, "MODEL BEFORE SAVE");
            File.SetLastWriteTimeUtc(custom, written);
            var newest = Save(2, 1, new(true, 1, 1, "checkpoint_retention_preserved"));
            if (File.Exists(older) || !File.Exists(newest) || !File.Exists(manual) || File.ReadAllText(custom) != "MODEL BEFORE SAVE")
                throw new Exception("Retention changed an unowned or edited checkpoint.");
        }));

        test("checkpoint corrupt ownership ledger never causes cleanup or a false successful receipt", () => Fixture((dir, model) =>
        {
            string first;
            using (var backup = StageCheckpointFiles.CreateVerified(model, "a", At))
            {
                first = backup.BackupPath;
                if (!StageCheckpointFiles.RecordAndPrune(dir, backup, 1, At).MetadataWritten)
                    throw new Exception("First receipt missing.");
            }
            File.WriteAllText(Directory.GetFiles(dir, "stage-checkpoints-*.json").Single(), "{");
            using var next = StageCheckpointFiles.CreateVerified(model, "b", At.AddSeconds(1));
            var result = StageCheckpointFiles.RecordAndPrune(dir, next, 1, At.AddSeconds(2));
            if (result.MetadataWritten || result.Warning is null || !File.Exists(first) || !File.Exists(next.BackupPath))
                throw new Exception("Malformed ownership records allowed cleanup.");
        }));
    }
}
