// The list of connections with each bank's logo, status and link.
import {
  Avatar,
  List,
  ListItem,
  ListItemAvatar,
  ListItemText,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Typography,
} from "@mui/material";
import type { ReactNode } from "react";
import bmo from "./logos/bmo.png";
import eq from "./logos/eq.png";
import nbdb from "./logos/nbdb.png";
import questrade from "./logos/questrade.png";
import rogers from "./logos/rogers.png";

export type Bank = keyof typeof logos;

export const bankSites: Record<Bank, string> = {
  BMO: "https://www1.bmo.com/banking/digital/login",
  "Rogers Bank": "https://selfserve.rogersbank.com/home",
  "EQ Bank": "https://secure.eqbank.ca/dashboard",
  NBDB: "https://client.bnc.ca/nbdb/login",
  Questrade: "https://login.questrade.com",
  Tangerine: "https://www.tangerine.ca/app/#/login/login-id?locale=en_CA",
  "American Express Canada":
    "https://www.americanexpress.com/en-ca/account/login",
};

const logos = {
  BMO: bmo,
  "Rogers Bank": rogers,
  "EQ Bank": eq,
  NBDB: nbdb,
  Questrade: questrade,
  Tangerine: undefined,
  "American Express Canada": undefined,
};
export function Icon({ bank }: { bank: Bank }) {
  return <Avatar alt="" src={logos[bank]} variant="rounded" />;
}
export function ConnectionList({
  rows,
  compact,
}: {
  rows: { bank: Bank; status: string; button: ReactNode }[];
  compact: boolean;
}) {
  return (
    <>
      <Typography component="h2" variant="h5">
        Bank connections
      </Typography>
      {compact ? (
        <List disablePadding aria-label="Bank connections">
          {rows.map((row) => (
            <ListItem key={row.bank} divider disableGutters>
              <ListItemAvatar>
                <Icon bank={row.bank} />
              </ListItemAvatar>
              <ListItemText
                primary={row.bank}
                secondary={row.status || undefined}
              />
              {row.button}
            </ListItem>
          ))}
        </List>
      ) : (
        <TableContainer>
          <Table aria-label="Bank connections">
            <TableHead>
              <TableRow>
                <TableCell>Institution</TableCell>
                <TableCell>Connection status</TableCell>
                <TableCell align="right">Action</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.bank}>
                  <TableCell component="th" scope="row">
                    <Stack
                      direction="row"
                      spacing={2}
                      sx={{ alignItems: "center" }}
                    >
                      <Icon bank={row.bank} />
                      <Typography>{row.bank}</Typography>
                    </Stack>
                  </TableCell>
                  <TableCell>{row.status}</TableCell>
                  <TableCell align="right">{row.button}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </TableContainer>
      )}
    </>
  );
}
