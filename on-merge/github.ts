import { getOctokit } from '@actions/github';
import * as core from '@actions/core';

type GithubOptions = {
  accessToken: string;
  owner: string;
  repo: string;
};

type HasNumber = {
  number: number;
};
type HasLabels = {
  labels: { name: string }[];
};

export class GithubWrapper {
  github: ReturnType<typeof getOctokit>['rest'];
  owner: string;
  repo: string;

  constructor({ accessToken, owner, repo }: GithubOptions) {
    this.github = getOctokit(accessToken).rest;
    this.owner = owner;
    this.repo = repo;
  }

  async getFileContent(filePath: string, ref = 'main') {
    core.info(`[GH-API] Fetching file content: ${filePath} (ref: ${ref})`);
    const response = await this.github.repos.getContent({
      owner: this.owner,
      repo: this.repo,
      ref,
      path: filePath,
    });
    const content = Buffer.from((response.data as any).content, 'base64').toString();
    core.info(`[GH-API] Successfully fetched ${filePath}, size: ${content.length} bytes`);
    if (filePath.endsWith('.json')) {
      return JSON.parse(content);
    }
    return content;
  }

  async addLabels(issue: HasNumber & Partial<HasLabels>, labels: string[]) {
    core.info(`[GH-API] Adding labels to issue #${issue.number}: ${labels.join(', ')}`);
    const response = await this.github.issues.addLabels({
      owner: this.owner,
      repo: this.repo,
      issue_number: issue.number,
      labels,
    });
    for (const label of labels) {
      if (issue.labels && !issue.labels.some((l) => l.name === label)) {
        issue.labels.push({ name: label });
      }
    }
    core.info(`[GH-API] Labels added successfully to issue #${issue.number}`);
    return response.data;
  }

  removeLabels(issue: HasNumber & HasLabels, labels: string[]) {
    core.info(`[GH-API] Removing labels from issue #${issue.number}: ${labels.join(', ')}`);
    return Promise.all(labels.map((label) => this.removeLabel(issue, label)));
  }

  async removeLabel(issue: HasNumber & HasLabels, label: string) {
    core.info(`[GH-API] Removing label from issue #${issue.number}: ${label}`);
    issue.labels = issue.labels.filter((l) => l.name !== label);
    const response = await this.github.issues.removeLabel({
      owner: this.owner,
      repo: this.repo,
      issue_number: issue.number,
      name: label,
    });
    core.info(`[GH-API] Label removed successfully from issue #${issue.number}: ${label}`);
    return response;
  }

  async createComment(issueNumber: number, body: string) {
    core.info(`[GH-API] Creating comment on issue #${issueNumber}, length: ${body.length} chars`);
    const response = await this.github.issues.createComment({
      owner: this.owner,
      repo: this.repo,
      issue_number: issueNumber,
      body,
    });
    core.info(`[GH-API] Comment created successfully on issue #${issueNumber}`);
    return response.data;
  }

  async addAssignees(issueNumber: number, assignees: string[]) {
    core.info(`[GH-API] Assigning ${assignees.join(', ')} to issue #${issueNumber}`);
    await this.github.issues.addAssignees({
      owner: this.owner,
      repo: this.repo,
      issue_number: issueNumber,
      assignees,
    });
  }

  async getApprovers(pullNumber: number): Promise<string[]> {
    core.info(`[GH-API] Fetching reviews for PR #${pullNumber}`);
    const response = await this.github.pulls.listReviews({
      owner: this.owner,
      repo: this.repo,
      pull_number: pullNumber,
    });

    // Walk reviews chronologically and keep the latest state per reviewer,
    // so a dismissed/changed approval doesn't count.
    const latestStateByUser = new Map<string, string>();
    for (const review of response.data) {
      const login = review.user?.login;
      if (!login || !review.state) continue;
      latestStateByUser.set(login, review.state);
    }

    const approvers = Array.from(latestStateByUser.entries())
      .filter(([, state]) => state === 'APPROVED')
      .map(([login]) => login);
    core.info(
      `[GH-API] Found ${approvers.length} approver(s) for PR #${pullNumber}: ${approvers.join(', ')}`,
    );
    return approvers;
  }

  async hasOpenOrMergedBackport(pullNumber: number, targetBranch: string): Promise<boolean> {
    const head = `${this.owner}:backport/${targetBranch}/pr-${pullNumber}`;
    core.info(`[GH-API] Checking for an existing backport PR with head ${head}`);
    const response = await this.github.pulls.list({
      owner: this.owner,
      repo: this.repo,
      head,
      state: 'all',
      per_page: 10,
    });
    const existing = response.data.some(
      (pullRequest) => pullRequest.state === 'open' || Boolean(pullRequest.merged_at),
    );
    core.info(`[GH-API] Open or merged backport for ${targetBranch}: ${existing}`);
    return existing;
  }

  async updatePullRequest(number: number, updateFields: { body: string }) {
    core.info(`[GH-API] Updating PR #${number}, body length: ${updateFields.body.length} chars`);
    const response = await this.github.pulls.update({
      owner: this.owner,
      repo: this.repo,
      pull_number: number,
      ...updateFields,
    });
    core.info(`[GH-API] PR #${number} updated successfully`);
    return response.data;
  }
}
