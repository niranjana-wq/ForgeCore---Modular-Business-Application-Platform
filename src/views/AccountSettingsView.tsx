import React, { useState } from 'react';
import { CheckCircle2, KeyRound, UserCheck } from 'lucide-react';
import {
  Button,
  Input,
  SectionHeader,
  Surface,
} from '../packages/forgecore-ui/index.tsx';

interface AccountSettingsViewProps {
  email: string;
  initialDisplayName: string;
  recoveryNotice?: string | null;
  onUpdateProfile: (displayName: string) => Promise<void>;
  onUpdatePassword: (newPassword: string) => Promise<void>;
}

export const AccountSettingsView: React.FC<AccountSettingsViewProps> = ({
  email,
  initialDisplayName,
  recoveryNotice,
  onUpdateProfile,
  onUpdatePassword,
}) => {
  const [displayName, setDisplayName] = useState(initialDisplayName);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileSaved, setProfileSaved] = useState(false);

  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [savingPassword, setSavingPassword] = useState(false);
  const [passwordMessage, setPasswordMessage] = useState<string | null>(null);
  const [passwordError, setPasswordError] = useState<string | null>(null);

  const handleProfileSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!displayName.trim()) return;
    setSavingProfile(true);
    setProfileSaved(false);
    try {
      await onUpdateProfile(displayName.trim());
      setProfileSaved(true);
    } finally {
      setSavingProfile(false);
    }
  };

  const handlePasswordSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setPasswordMessage(null);
    setPasswordError(null);
    if (newPassword.length < 10) {
      setPasswordError('Password must be at least 10 characters.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordError('Passwords do not match.');
      return;
    }
    setSavingPassword(true);
    try {
      await onUpdatePassword(newPassword);
      setNewPassword('');
      setConfirmPassword('');
      setPasswordMessage('Password updated successfully.');
    } catch (err) {
      setPasswordError(err instanceof Error ? err.message : 'Unable to update password.');
    } finally {
      setSavingPassword(false);
    }
  };

  return (
    <div className="space-y-6">
      <SectionHeader
        title="Account Profile & Security"
        description="Manage your personal identity across all ForgeCore workspaces and update your authentication password."
      />

      {recoveryNotice && (
        <div className="rounded-lg border border-[var(--fc-primary)]/30 bg-[var(--fc-primary)]/10 px-4 py-2.5 text-xs font-medium text-[var(--fc-text)]">
          {recoveryNotice}
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        <Surface className="space-y-4">
          <div className="flex items-center gap-2">
            <UserCheck className="h-4 w-4 text-[var(--fc-primary)]" />
            <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
              Profile Details
            </h2>
          </div>

          <form onSubmit={handleProfileSubmit} className="space-y-3.5">
            <div>
              <label className="mb-1 block text-xs font-medium text-[var(--fc-muted)]">
                Account Email
              </label>
              <Input value={email} disabled className="opacity-70" />
            </div>

            <div>
              <label
                htmlFor="account-display-name"
                className="mb-1 block text-xs font-medium text-[var(--fc-muted)]"
              >
                Display Name
              </label>
              <Input
                id="account-display-name"
                value={displayName}
                onChange={(e) => {
                  setDisplayName(e.target.value);
                  setProfileSaved(false);
                }}
                placeholder="Your full name"
                required
              />
            </div>

            <div className="flex items-center gap-3 pt-1">
              <Button type="submit" variant="primary" disabled={savingProfile}>
                {savingProfile ? 'Saving...' : 'Save Profile'}
              </Button>
              {profileSaved && (
                <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--fc-success)]">
                  <CheckCircle2 className="h-3.5 w-3.5" />
                  Profile updated
                </span>
              )}
            </div>
          </form>
        </Surface>

        <Surface className="space-y-4">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 text-[var(--fc-primary)]" />
            <h2 className="font-display text-base font-semibold text-[var(--fc-text)]">
              Change Password
            </h2>
          </div>

          <form onSubmit={handlePasswordSubmit} className="space-y-3.5">
            <div>
              <label
                htmlFor="new-password"
                className="mb-1 block text-xs font-medium text-[var(--fc-muted)]"
              >
                New Password
              </label>
              <Input
                id="new-password"
                type="password"
                minLength={10}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                placeholder="Minimum 10 characters"
                required
              />
            </div>

            <div>
              <label
                htmlFor="confirm-password"
                className="mb-1 block text-xs font-medium text-[var(--fc-muted)]"
              >
                Confirm New Password
              </label>
              <Input
                id="confirm-password"
                type="password"
                minLength={10}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                placeholder="Re-enter password"
                required
              />
            </div>

            {passwordError && (
              <div className="text-xs font-medium text-[var(--fc-error)]">{passwordError}</div>
            )}
            {passwordMessage && (
              <div className="inline-flex items-center gap-1.5 text-xs font-medium text-[var(--fc-success)]">
                <CheckCircle2 className="h-3.5 w-3.5" />
                {passwordMessage}
              </div>
            )}

            <div className="pt-1">
              <Button type="submit" variant="secondary" disabled={savingPassword}>
                {savingPassword ? 'Updating...' : 'Update Password'}
              </Button>
            </div>
          </form>
        </Surface>
      </div>
    </div>
  );
};
