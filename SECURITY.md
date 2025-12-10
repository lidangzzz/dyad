# Security Policy

## Supported Versions

We will provide security fixes for the latest version of Dyad and encourage Dyad users through auto-updates to use the latest version of the app.

## 🔒 Security Features

### Automated Security Scanning

We have implemented comprehensive automated security scanning using multiple tools:

1. **Snyk** - Dependency vulnerability scanning
2. **Semgrep** - Static code analysis for security issues
3. **TruffleHog** - Secrets detection in codebase
4. **npm Audit** - Native Node.js vulnerability scanning

### CI/CD Security Integration

Security scans run automatically on:
- All pull requests
- Pushes to main/develop branches
- Daily scheduled scans

### Pre-commit Security Checks

Quick security checks run on every commit to detect:
- Secrets in staged files
- Common security vulnerabilities

## 🛠️ Running Security Scans Locally

### Full Security Scan

Run all security tools at once:
```bash
npm run security:scan
```

### Individual Tools

Run specific security tools:

```bash
# Snyk dependency scanning
npm run security:snyk

# Semgrep code analysis
npm run security:semgrep

# TruffleHog secrets detection
npm run security:trufflehog

# npm audit
npm run security:audit

# Generate consolidated report
npm run security:report
```

### Security Reports

After running scans, detailed reports are generated in:
- `security-reports/security-summary.json` - JSON summary
- `security-reports/security-report.html` - HTML report

## Reporting a Vulnerability

Please file security vulnerabilities by using [report a vulnerability](https://github.com/dyad-sh/dyad/security/advisories/new). Please do not file security vulnerabilities as a regular issue as the information could be used to exploit Dyad users.
